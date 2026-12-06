# @superdurable/dex-agents-vercel-ai

Durable [Vercel AI SDK](https://ai-sdk.dev) agent sessions on Dex. One Flow
execution is one agent session, and the Flow ID is the session ID. The session
runs in Step mode: each AI SDK model call is a `RunModel` Step, and each tool
call is its own Dex Step, in parallel with the other calls of the response.
A crash reruns only the Step that was running, and a write runs at most once
unless its policy allows retries.

The session Flow, its RPCs, persistence, and live events come from
[`@superdurable/dex-agents`](https://github.com/superdurable/dex/blob/main/agents/typescript/core/README.md). This package supplies the AI
SDK runner and a factory. It implements the Vercel AI SDK row of
[`docs/design/plan/agent-framework-adapters.md`](https://github.com/superdurable/dex/blob/main/docs/design/plan/agent-framework-adapters.md).

## Installation

Install the adapter with its peer dependencies, the session core, the Dex SDK,
and AI SDK 7:

```bash
npm i @superdurable/dex-agents-vercel-ai @superdurable/dex-agents @superdurable/dex ai zod
```

`@superdurable/dex` and `@superdurable/dex-agents` are peer dependencies.
The application installs exactly one copy of each, because the Dex Registry
matches Flow classes and RPC registrations by identity, and the session
recognizes `ToolExecutionError` only from its own copy of the core. `ai` is a peer dependency too, and `zod` is a peer
dependency of `ai`. Requirements: Node `^22.0.0 || ^24.0.0`,
`@superdurable/dex` 1.45.17, and `ai` 7.0.159 or a later 7.x release.

Develop the package inside this repository with `./ci.sh`. There
`@superdurable/dex-agents` is a `file:../core` devDependency, and the
package's `.npmrc` sets `install-links=true` so npm copies the built core
instead of symlinking it; a symlinked core would load a second
`@superdurable/dex`. Consumers of the published package need neither:

```bash
cd agents/typescript/vercel-ai
DEXCLI=/path/to/dexcli ./ci.sh
```

## Example

```ts
import { openai } from "@ai-sdk/openai";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { jsonSchema, tool } from "ai";
import {
  ToolExecutionError,
  createVercelAiAgentSessionFlow,
  getAgentToolExecutionScope,
} from "@superdurable/dex-agents-vercel-ai";
import { startAgentSession } from "@superdurable/dex-agents";

const orderInput = jsonSchema<{ orderId: string }>({
  type: "object",
  properties: { orderId: { type: "string" } },
  required: ["orderId"],
});

export const supportAgentFlow = createVercelAiAgentSessionFlow(
  {
    model: openai("gpt-5"),
    instructions: "You help customers with their orders. Ask before refunding.",
    tools: {
      get_order: tool({
        description: "Look up an order by ID",
        inputSchema: orderInput,
        execute: async ({ orderId }) => {
          const order = await orders.find(orderId);
          if (order === undefined) {
            throw new ToolExecutionError(`order ${orderId} does not exist`);
          }
          return order;
        },
      }),
      refund_order: tool({
        description: "Refund an order",
        inputSchema: orderInput,
        execute: async ({ orderId }) => {
          // The key is stable across the attempts of this call's tool Step.
          const idempotencyKey = getAgentToolExecutionScope()?.idempotencyKey ?? orderId;
          return payments.refund(orderId, { idempotencyKey });
        },
      }),
    },
    toolPolicies: {
      get_order: { effect: "read" },
      refund_order: { effect: "idempotent_write", requiresApproval: true },
    },
  },
  "SupportAgent",
  { interruptDeadlineMs: 24 * 60 * 60 * 1000 },
);

const registry = new Registry([supportAgentFlow]);
// Only one running process may use .dex-cache. Give each Worker replica its own directory.
const blobCache = openBlobCache({ directory: ".dex-cache", maxBytes: 64 * 1024 * 1024 });
const worker = new Worker(registry, blobCache, { serverAddress: "127.0.0.1:8801" });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 10_000 });
const client = new Client(registry, blobCache, { serverAddress: "127.0.0.1:8801" });

const sessionId = "session-42";
await startAgentSession(client, supportAgentFlow, sessionId, { initialMessage: "Please refund order 42" });

// Later, for example from an approval endpoint:
const snapshot = await client.invokeRPC(supportAgentFlow.getAgentSnapshot, sessionId);
for (const interrupt of snapshot.pendingInterrupts) {
  await client.invokeRPC(supportAgentFlow.resolveInterrupt, sessionId, {
    interruptId: interrupt.interruptId,
    approved: true,
    rejectionMessage: null,
  });
}
await client.invokeRPC(supportAgentFlow.sendUserMessage, sessionId, { text: "Thanks!" });
```

`orders` and `payments` stand for the application's services. Build the Flow
the same way in every Worker and Client process: a deferred tool may run in a
different Worker than the one that ran the model call. The RPCs are
`send_user_message`, `resolve_interrupt`, `get_agent_snapshot`, and
`list_agent_messages`; see the core README for their contract and for reading
`AgentEvents`.

## How a turn runs

```text
RunModel -> CallTool | CallSingleAttemptTool | AwaitToolApproval (one per call, in parallel)
         -> ResumeTurn -> RunModel -> ... -> final answer
```

1. The session stores the user message as `{ role: "user", content: text }`.
2. `RunModel` rebuilds `messages` from the stored history and makes one AI SDK
   model call with `streamText`. Every tool reaches the model without
   `execute`, so the AI SDK returns the response's tool calls instead of
   running them.
3. The runner returns the calls and stores the turn's response messages so far
   with them, so Dex Web shows the model's text and tool calls while a call
   runs or waits for approval. The run state keeps the turn's model steps.
   Each call runs the tool's original `execute` in its own Step, chosen by its
   policy, after `AwaitToolApproval` when approval is required.
4. When every call has a final record, the next `RunModel` adds one AI SDK tool
   result per call in a tool message after the response. A succeeded call becomes the
   tool's output, through its `toModelOutput` when it has one; each `RunModel`
   attempt converts it again. A rejected call
   becomes `execution-denied` with the rejection message. A failed or
   `outcome_unknown` call becomes `error-text` with the core's outcome text.
5. It then checks the agent's `stopWhen` over every model step of the turn, as
   the AI SDK loop does after a step's tools ran. When a condition is met, the
   turn ends with those results and no further model call. Otherwise it makes
   the next model call.
6. A response without tool calls ends the turn. The runner returns every
   message of the turn that is not stored yet: the last results and the
   answer.

Three cases follow the AI SDK loop rather than one model call per `RunModel`:

- When a response ends with a finish reason other than `stop` or `tool-calls`,
  such as `length` or `content-filter`, the AI SDK runs none of its tool calls.
  The runner runs none either: it records an `error-text` result, "The tool
  call was not run: the model response ended with finish reason <reason>.",
  for each call, so the history stays valid, and ends the turn.
- When every tool call of a response fails AI SDK validation, such as an
  unknown tool or invalid input, the AI SDK already has an error result for
  each call. The same `RunModel` then calls the model again with those errors,
  unless `stopWhen` is met. No tool runs. A response that mixes valid and
  invalid calls sends only the valid ones to their Steps.
- When a provider-executed tool with `supportsDeferredResults` has a call
  whose result the provider has not returned yet, and it is the only pending
  call, the AI SDK calls the model again in the same `RunModel` to collect the
  result, unless `stopWhen` is met. No Dex tool Step runs for it.

A response that mixes valid and invalid calls stores its tool message of
invalid-call errors only with the valid calls' results, so the response keeps
one tool message.

The runner passes `toolApproval: () => "not-applicable"` to `streamText`, so
Dex policies own approval.

When the user steers or cancels a turn, or the turn fails, the runner's
`buildUnfinishedTurnMessages` stores a tool result for each call of the turn
that has none, from the call's final record, as the next model call would have
received it. A steered call that never ran gets the core's steering or
cancellation result. A call without a final record gets the core's
unknown-outcome text. A steered or cancelled turn then stores no note, and the
next turn sends every call with its result. A failed turn still appends the
core's turn-failure note through this runner's `buildUserMessage` after those
results, as a plain user message, so the model does not repeat a write.

That method runs no application code. A succeeded call of a tool with
`toModelOutput` whose result is not stored yet, usually a call of the last
response, gets the text result `toolCallOutputOmittedResult`, exported by this
package: "The tool call succeeded. Its output is omitted because the turn ended
before the application processed it. Do not repeat the call." Its converted
result exists only inside a model call, and its raw output may hold what
`toModelOutput` keeps from the model, so neither is stored. Results of earlier
rounds were already stored with their converted output. Only a call without a
succeeded final record gets the core's unknown-outcome text.

Since 0.6.20, the core's tool call notes never copy a tool output: they show
the core's `omittedOutputToolResult` for every succeeded call.
`describeModelVisibleToolOutput` returns `null`, because language model
middleware, such as one that `wrapLanguageModel` adds, may change tool results
in each model call, and the runner cannot detect it. Unfinished and rebuilt
turns still carry results as tool result parts, which pass through that
middleware. In them, a succeeded call gets `toolCallOutputOmittedResult`
without images unless its tool Step recorded that the tool had no
`toModelOutput`, and the Worker's tool of that name has none either. A
renamed, removed, or replaced tool's lost `toModelOutput` cannot be checked.

### Upgrading from 0.6.11

Adapter 0.6.12 writes run state version 2, because its run state no longer
holds the turn's stored messages. It still reads version 1, so it resumes every
turn that 0.6.11 started. Adapter 0.6.11 refuses version 2: the model call it
takes over fails with `TypeError`, and after the retries the turn fails with
the core's failure note. No stored message is lost or written twice.

Upgrade all Workers of the Flow type together, or drain the 0.6.11 Workers
before 0.6.12 Workers take work, so no turn moves from a 0.6.12 Worker to a
0.6.11 one. A turn that 0.6.11 ends after 0.6.12 stored its
tool calls leaves those calls without a stored result. Every later model call
sends each such call with the unknown-outcome text, so the provider never
receives a call without a result; the stored messages do not change.

## Effects

| Effect | Step | Retry | Crash mid-call | Default approval |
| --- | --- | --- | --- | --- |
| `read` | `CallTool` | Up to 3 attempts | Runs again; `failed` after the last attempt | No |
| `idempotent_write` | `CallTool` | Up to 3 attempts, key `<flowId>/<turnId>/<toolCallId>` | Runs again with the same key; `outcome_unknown` after the last attempt | No |
| `non_idempotent_write` | `CallSingleAttemptTool` | One attempt | `outcome_unknown` | Yes |
| `unclassified` | `CallSingleAttemptTool` | One attempt | `outcome_unknown` | Yes |
| Provider-executed tool | Inside the provider's model call in `RunModel` | With the model call | Runs again | Never |

A tool's effect comes from its `toolPolicies` entry, then from trusted MCP
annotations, then from `defaultToolEffect` (default `unclassified`). A
tool-level `needsApproval: true` requires approval unless the tool's policy
sets `requiresApproval`.

Throw `ToolExecutionError` from `execute` for a failure the model should see:
the call is recorded as `failed` and not retried. This differs from a plain
AI SDK loop, where any thrown error becomes a tool error for the model. Here
any other error, crash, or timeout fails the Step attempt, and the table above
applies: `CallTool` retries, then records `failed` for a `read` and
`outcome_unknown` for a write. The model then sees the core's text for that
status.

## Agent definition

`createVercelAiAgentSessionFlow(agent, flowType, options?)` validates the agent
and returns a new `AgentSessionFlow`. `options` takes the core's
`eventStreamCapacityBytes` and `interruptDeadlineMs`.

| Field | Default | Meaning |
| --- | --- | --- |
| `model` | required | AI SDK `LanguageModel`, such as `openai("gpt-5")` or a gateway model ID |
| `instructions` | none | AI SDK `instructions` of every model call |
| `tools` | none | AI SDK tools by name; each needs `execute` unless provider-executed |
| `toolPolicies` | none | Dex `ToolPolicy` by tool name; keys must name tools, or source tools when `toolSources` is set |
| `toolSources` | none | Tool sources, such as `ConnectorToolSource`; see [Tool sources](#tool-sources) |
| `toolSourceListingTimeoutMs` | 10 seconds | How long one `RunModel` waits for each source's listing |
| `defaultToolEffect` | `"unclassified"` | Effect of a tool without a policy or trusted annotations |
| `shouldTrustMcpToolAnnotations` | `false` | Classify tools by `metadata.annotations`, as `@ai-sdk/mcp` sets them |
| `stopWhen` | `isStepCount(20)` | AI SDK stop conditions over every model step of the turn |
| `toolChoice` | AI SDK default | Tool choice of every model call |
| `callSettings` | none | `temperature`, `maxOutputTokens`, and the other AI SDK call settings |
| `providerOptions` | none | AI SDK `providerOptions` of every model call |
| `maxRetries` | AI SDK default, 2 | AI SDK retries of one model call within one Dex attempt |
| `headers` | none | Extra HTTP headers of every model call |

Stop conditions receive the turn's steps. A step from an earlier `RunModel` is
rebuilt from the run state and has `stepNumber`, `finishReason`, `text`,
`toolCalls`, `toolResults` (succeeded calls), `content`, and `usage`; its other
`StepResult` fields are absent. `isStepCount` and `hasToolCall` need only
these.

The factory throws `TypeError` for a tool without `execute`, a tool with a
`needsApproval` function, a policy for an unknown or provider-executed tool,
and the core's invalid options.

## Tool sources

`toolSources` takes the core's tool sources, such as `ConnectorToolSource`
from `@superdurable/dex-agents/connectors`, which offers reviewed Connector
operations. Install `@superdurable/connectors-sdk` and the Connector packages.

```ts
import manifest from "@superdurable/connector-stripe/dex-connector.json" with { type: "json" };
import { CreateRefundInputSchema, newProjectConnection } from "@superdurable/connector-stripe";
import { ConnectorToolSource, connectorTool } from "@superdurable/dex-agents/connectors";

const stripe = newProjectConnection(project, "billing-stripe");
const refunds = new ConnectorToolSource([
  connectorTool(stripe.operations.createRefund(), stripe.reference, {
    manifest,
    inputValidator: CreateRefundInputSchema,
  }),
]);
```

Pass `toolSources: [refunds]` in the agent definition.

- Every `RunModel` lists each source and offers its tools after the agent's
  tools, as AI SDK tools with the source's description and JSON Schema and
  without `execute`.
- A call of a source tool never runs inside the model call. The source
  builds the call, so its effect, its approval, and whether it is an ordered
  write come from the source; AI SDK `needsApproval` and MCP annotations do not apply. A
  `toolPolicies` entry for a connector tool changes only its approval.
- The call runs once in its own tool Step through the source's
  `executeDeferredToolCall`, with the tool Step's context, heartbeat
  checkpoint, and attempt, so a connector call keeps its Call ID and fence.
  `toolCallStepOptions` gives the Step the operation's timeout and retry
  policy. Connector writes of one response run one at a time in the model's
  order, and a write that does not succeed skips the later ones.
- The runner polls no tool tasks and asks no tool questions: a source call that
  asks a question records `failed`, and one that starts a task records
  `failed` for a `read` call and `outcome_unknown` otherwise.
- Each source needs a unique, stable `sourceName`, stored with every call it
  builds. A source whose listing throws or takes longer than
  `toolSourceListingTimeoutMs` (default 10 seconds) offers no tools in that
  model call.
- Definition fails with `TypeError` when a name a source declares repeats an
  agent tool or another source's tool. A listing that repeats one fails its
  `RunModel` attempt.

## Messages and events

Each AI SDK `ModelMessage` becomes one `AgentMessage`. `framework_item` holds
the message's JSON, with binary data encoded as base64, and is replayed
unchanged. The display fields are projections: `text` joins the text parts,
and the tool fields describe the tool call or tool result when the message
holds exactly one. A message with parallel tool calls or results keeps them
only in `framework_item`; parse it to show each call.

`RunModel` writes these events to `AgentEvents`; the session writes the others,
including `tool_call_started` and `tool_call_finished` from the tool Steps:

| Event | When |
| --- | --- |
| `text_delta` | Each AI SDK `text-delta` |
| `reasoning_delta` | Each AI SDK `reasoning-delta`, which providers send for their reasoning output |
| `vercel_ai.step_finished` | Each model step ends: `{"finish_reason","usage"}`, where `usage` has `AgentUsage` wire fields |

Every event carries `turn_id`, `step_execution_id`, and `attempt`. Group live
text as the core README describes, keeping only the highest attempt within one
Step execution. Usage counts one model call per AI SDK step; cached input
tokens come from `inputTokenDetails.cacheReadTokens` and reasoning tokens from
`outputTokenDetails.reasoningTokens`.

## Images

Pass a media store to show images to the model. The core README's Images
section describes references, stores, and limits.

```ts
import { S3MediaStore } from "@superdurable/dex-agents/s3";

const mediaStore = new S3MediaStore({ bucket: "agent-media", prefix: "sessions" });
const flow = createVercelAiAgentSessionFlow(supportAgent, "SupportAgent", { mediaStore });
```

- **User images.** With `mediaStore`, `send_user_message` accepts images. The
  model sees the user message as its text, then one AI SDK file part per image,
  in the message's order: `{ type: "file", mediaType, data: { type: "data",
  data: <bytes> } }`.
- **Tool result images.** A tool source's `ToolExecutionResult.images`, such as
  a connector or MCP result, reach the model as the tool result's `content`
  output: the output's text, then one file part per image. The stored tool
  result message's `images` lists them, each once and at most 20; the model
  still sees every image when parallel results share one message.
- **What is stored.** `framework_item` and `FrameworkRunState` hold each image
  as a text part `[image <uri>]` whose `providerOptions.dexAgents.imageReference`
  is the reference, never the bytes. Right before each `streamText` call, the
  runner reads the images with `loadImages` and replaces each such part with a
  file part. A store that cannot return an image fails the model call, and the
  `RunModel` Step retries. A replay after a crash sends the same prompt.
- **Without a store**, `send_user_message` refuses images and tool result
  images do not reach the model. A history that holds image placeholders, from
  a Worker that had a store, reaches the model as the placeholder text.
- An AI SDK tool's `toModelOutput` that returns file data still stores its bytes
  in `framework_item`, because it runs in `RunModel`. Return images from a tool
  source instead.

## Tracing

With the session's `tracing` option, each `RunModel` returns
`modelCallMetadata` from the AI SDK step results, so its `chat` span is named
`chat <modelId>`:

| Field | Source |
| --- | --- |
| `requestModel` | `step.model.modelId` |
| `providerName` | `step.model.provider`, mapped to its well-known `gen_ai.provider.name` value |
| `responseModel` | `step.response.modelId`, only when it differs from the requested model |
| `responseId` | Never set |
| `finishReasons` | `[step.finishReason]`, the AI SDK's unified reason, such as `tool-calls` |

`providerName` maps the AI SDK provider ID by its longest known dot-separated
prefix to a value of the pinned GenAI semantic conventions: `openai.responses`
becomes `openai`, `anthropic.messages` becomes `anthropic`,
`google.generative-ai` becomes `gcp.gemini`, and `google.vertex.chat`,
`googleVertex.anthropic.messages`, and `vertex.maas` become `gcp.vertex_ai`.
`amazon-bedrock` and `bedrock.anthropic.messages` become `aws.bedrock`, and
`azure.*`, whose package calls Azure OpenAI, becomes `azure.ai.openai`. The
`mistral`, `cohere`, `groq`, `deepseek`, `perplexity`, `xai`, and `moonshotai`
providers become `mistral`, `cohere`, `groq`, `deepseek`, `perplexity`, `x_ai`,
and `moonshot_ai`. Any other ID, such as `gateway`, an OpenAI-compatible
provider, or a custom provider name, passes through without its API suffix:
`togetherai.chat` becomes `togetherai`.

When the provider sends no response ID or response model, the AI SDK fills in
a generated ID and the requested model ID, and its public API does not say
which values the provider sent. So `responseId` is never set, and
`responseModel` is set only when it differs from the requested model, which
only the provider can cause. When one `RunModel` makes several model calls,
the model and provider fields are set only when every call shares them, and
`finishReasons` is left out. A `RunModel` that a stop condition ends before
any model call returns no metadata.

## Tool execution scope

`getAgentToolExecutionScope()` returns `{ flowId, turnId, attempt,
idempotencyKey, events }` while a session Step runs. In a tool Step,
`idempotencyKey` is the stable `<flowId>/<turnId>/<toolCallId>` key. Inside
`RunModel` it is `null`, and the scope covers the model call, including
middleware added with `wrapLanguageModel`. Outside a session Step it returns
`undefined`.

## Compaction

Since 0.3.0 the runner can compact a session that would outgrow the model's
context window. Pass `compaction: { contextWindowTokens }` in the session options, and optionally `summaryModel` in the agent definition; the summary call uses `generateText` on `summaryModel`, else `model`. Without a policy nothing changes, and a session
started before the upgrade starts compacting once its Worker has one.

- It compacts only between turns, before the first model call of a turn. A
  model call that continues a turn after its tool calls does not compact, so
  one turn's growth must fit in the rest of the window. Lower the trigger
  ratio when a turn can add more than about 15 percent of the window.
- The summary enters the model input as a user message before the kept turns.
  It is never stored as a message, and every message stays readable until
  retention deletes it behind the summary.
- The estimate counts three bytes of each stored message as one token, plus
  the instructions and tool definitions the runner can see. Set the policy's
  `reservedInputTokens` for the rest, such as dynamic instructions.
- The summary call gets the earlier turns as plain text, without tools.
- Provider-side compaction and a `prepareStep` the application adds outside this adapter change only the model input. Dex stores every message and owns the record.

See [Compaction and the storage bound](https://docs.superdurable.io/reference/agents/session-limits#compaction).

## Limits

- A crash in `RunModel` reruns that model call and any provider-executed tools
  in it. When the AI SDK calls the model again in the same `RunModel`, after
  calls that all failed validation or for a deferred provider result, a crash
  reruns those model calls too.
- Each model call and each tool call adds a Step round trip.
- A tool's `execute` receives `toolCallId` and `abortSignal`, but `messages` is
  empty and `context` is `undefined`. Tools that need `toolsContext`,
  `runtimeContext`, or a sandbox are not supported.
- The runner removes `onInputStart`, `onInputDelta`, and `onInputAvailable`
  from every tool that runs in a tool Step, because they would run inside
  `RunModel` and repeat with it. A provider-executed tool keeps them, so they
  run inside `RunModel` and repeat when it reruns.
- Tool inputs and outputs must survive JSON. The record stores the output as
  JSON text: `undefined` becomes `null`, a `bigint` becomes a decimal string,
  and an output JSON cannot hold, such as a circular one, becomes its
  `util.inspect` text. A schema transform that produces a non-JSON value, such
  as a `Date`, arrives in `execute` as its JSON form.
- Approval is Dex's: AI SDK `toolApproval` is not exposed, and a
  `needsApproval` function is rejected because Dex decides before it sees the
  input. Provider-executed tools never wait for approval.
- Every tool runs in Dex, so tools without `execute`, such as browser-side
  tools, are rejected.
- The adapter does not expose `prepareStep`, `activeTools`, `output`,
  steering, stream transforms, or telemetry settings.
- Tool call IDs come from the provider. The session requires them to be
  slash-free and unique within a turn, and fails the attempt otherwise; they
  may repeat across turns.
- While a turn runs, each succeeded tool output is stored twice: in the tool
  result message and in the model step summaries in `FrameworkRunState` that
  stop conditions read.
- A turn steered, cancelled, or failed before the model read a result of a
  tool with `toModelOutput` stores `toolCallOutputOmittedResult` for that
  call, so the model knows the call succeeded but never sees its output.
- Usage from a crashed attempt is lost, and AI SDK stream retries inside one
  step are not counted as model calls.
- The core's limits apply: best-effort events, and one queued message per
  turn. See [Compaction](#compaction) for long sessions.

## Follow-up: AI SDK UI message streams

A helper that serves a session to `useChat` as the AI SDK UI message stream
protocol is not part of this package yet. It would call `send_user_message`,
tail `AgentEvents` with `Client.readStream` from the newest resume token, map
`text_delta`, `reasoning_delta`, and tool events to UI message chunks, map
`interrupt_raised` to `tool-approval-request` and approval responses to
`resolve_interrupt`, and end at `turn_completed` or `turn_failed`. Two gaps need
a design first: the protocol cannot retract the partial text of a lower attempt
within one `step_execution_id`, and tool events carry no arguments, so the
helper would read them from `get_agent_snapshot`. Until then, rebuild the
conversation from `get_agent_snapshot` and render deltas from `AgentEvents`.

## Development

```bash
DEXCLI=/path/to/dexcli ./ci.sh
```

`ci.sh` builds the core, runs `npm ci` and `npm run typecheck`, then
`npm run test:integration`, which builds with `tsc` and runs `node --test` over
`dist/test/integ`. The tests start private `dexcli dev --engine zd` engines on
free ports and need no model key. `test/fixtures/scripted-language-model.ts`
is an AI SDK `MockLanguageModelV4` that decides only from its prompt, so the
tests prove history and tool result replay. It records every model call in an
`InvocationLog` and its prompt in `model-prompts.jsonl`, with bytes as base64,
and reports provider `dex-test`, model `scripted-model`, and
response model `scripted-model-2026-11`. Commands in the last user message:

| Command | Model response |
| --- | --- |
| `call <tool> [and <tool>]` | Calls every listed tool without a result in one response, then answers `<tool> -> <result>` joined with ` \| ` |
| `call <tools> then <tools>` | Calls each group in turn, after the previous group has results |
| `call <tools> then fail` | Like `call`, but the model call fails once every tool has a result |
| `call <tools> then pause` | Like `call`, but waits at the `turn` FileGate before answering |
| `call invalid <tool>` | Calls the tool with input its schema rejects |
| `truncate <tool>` | Calls the tool in a response that ends with finish reason `length` |
| `history` | Answers with every earlier user and assistant text |
| `think` | Streams a reasoning part, then answers `thought done` |
| `slow stream` | Streams text tagged with the Step attempt, waits at the gate, then answers |
| `unidentified <text>` | Sends no response ID or response model, then answers `echo: unidentified <text>` |
| anything else | Answers `echo: <text>` |

Tool call IDs are `call-<n>-<tool>`, where `n` counts the user messages in the
prompt. Tools record each real run in an `InvocationLog`, using
`getAgentToolExecutionScope()` for the session ID.

The tests check each turn's Step shape with `readStepHistory` and cover:

- `RunModel`, `CallTool`, `ResumeTurn`, `RunModel` for a read tool, with history
  replay, `toModelOutput` on the recorded output, usage, events, and tool input
  callbacks that never run;
- `get_agent_snapshot` and `list_agent_messages`;
- rejection reaching the model, duplicate `resolve_interrupt`, an idempotent
  write, `needsApproval`, and a `ToolExecutionError`;
- parallel tool Steps, and reads that finish while a sibling write waits for
  approval, with every result in one tool message;
- two rounds of tool calls in one turn;
- a `hasToolCall` stop condition that ends the turn after a write without
  another model call, and `isStepCount(2)` counted across `RunModel` Steps;
- a `length` finish reason that runs no tool, and invalid input answered in the
  same `RunModel`;
- the turn-failure note after a failed model call, after the stored results,
  replayed on the next turn;
- the turn's messages stored while a call waits for approval, with no message
  stored twice, also for a response that mixes a valid and an invalid call; a
  turn steered or cancelled after tool calls, which stores
  each call's result and no note; a call left open by a Worker without
  `buildUnfinishedTurnMessages`; a version 1 run state of an earlier adapter;
  and an asynchronous, impure `toModelOutput` whose private output field never
  reaches a stored tool result after a steer, a cancel, or a failure, with a
  record that still fits the value limit;
- a plain error that exhausts `CallTool` retries and records `outcome_unknown`,
  and outputs JSON cannot hold;
- trusted MCP annotations and reasoning deltas;
- the model call metadata on each `chat` span, read from an in-memory
  OpenTelemetry exporter;
- approval across a Worker restart; `outcome_unknown` after a SIGKILL during
  `CallSingleAttemptTool`; and SIGKILL during `RunModel`, which reruns only that
  model call, before and after streamed output;
- with a `LocalDirectoryMediaStore`, a user image and a `take_screenshot` tool
  source image in the model prompt as file parts with their exact bytes, only
  references in stored messages and the run state, the same prompt after a
  SIGKILL during `RunModel`, and a session without a store refusing images.
