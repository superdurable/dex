# Dex TypeScript examples

These examples target [`@superdurable/dex@1.38.0`](https://www.npmjs.com/package/@superdurable/dex).

The [AI Agent](./src/products/ai-agent) also depends on the Dex Agents library,
[`@superdurable/dex-agents@0.5.0`](https://www.npmjs.com/package/@superdurable/dex-agents),
installed from npm. The [agent harness examples](./src/products/agent-harnesses) add its adapters for
the Claude Agent SDK, the OpenAI Agents SDK, the Vercel AI SDK, Mastra, and Pi, also 0.5.0. Both offer
the Slack Connector as an agent tool through [`@superdurable/connector-slack@0.2.0`](https://www.npmjs.com/package/@superdurable/connector-slack)
and [`@superdurable/connectors-sdk@0.9.0`](https://www.npmjs.com/package/@superdurable/connectors-sdk).

The sample process runs one pull Worker and an HTTP controller on port `8080`.
The Worker needs only an outbound connection to the Dex Server. Step `execute` / `waitFor` / RPC handlers may
`await` the shared `Client` directly (async await on the Worker). Disk
BlobCaches are under `DEX_BLOB_CACHE_DIR`.

Controllers handle expected duplicate and missing-Flow failures through
concrete SDK error classes; no example compares Dex sub-status metadata.

RPC and mutation calls can return `FlowNotActiveOrNotFoundError` when the Flow is missing
or the operation requires an active execution that has ended. A query-only RPC
can still read a retained terminal Flow when it has no locks, transactionality,
durable effects, or Server-forced Update routing. At that confirmed read boundary,
handle the error as missing or unavailable without a lifecycle probe, a short
`WaitForFlow` timeout, or historical Step-output decoding. RPC success alone does
not prove that the Flow is active.

## Layout

```
src/
├── products/       # real-world business scenarios
├── patterns/       # design patterns
├── primitives/     # one minimal example per Dex primitive
├── config/         # env and Cron schedule bootstrap
└── main.ts         # Worker and HTTP entrypoint
```

HTTP routes use category prefixes:

- `/products/<kebab>/...` — e.g. `/products/job-post/create`
- `/patterns/<kebab>/...` — e.g. `/patterns/polling/start`
- `/primitives/<kebab>/...` — e.g. `/primitives/channel/approve`

## Run locally

```bash
dexcli dev
cd examples/typescript
npm install
npm start
```

The Worker synchronizes all registered Indexed Attributes with Dex before it
opens its task streams; no backend CLI registration is required.

The examples share namespace-level slots by index type: `keyword1`,
`text1`, `int1`, and numbered later slots such as `keyword2`.
Use a fresh local store and a new port after changing an example's index schema.

Application searches must constrain `FlowType` and parenthesize caller filters.
The sample search endpoints enforce their Flow type.

Use Node.js 22.19 or later, or Node.js 24; pi-ai needs 22.19. Defaults connect to Dex at `localhost:8801`. Override with
`DEX_FLOW_SERVICE_ADDRESS`, `DEX_EXAMPLES_HTTP_ADDRESS`, and `DEX_BLOB_CACHE_DIR`.

Workers always use pull task streams, one per execution slot. Startup waits for
Dex to register a shared Step and RPC slot, plus a reserved RPC slot when one is
configured, before accepting HTTP requests.

Worker routing is automatic. Clients do not configure Worker targets.

## Verify

```bash
npm test                 # SubscriptionBilling unit tests
npm run test:integ       # product integ tests (requires Dex)
npm run smoke            # every product + pattern HTTP route
./run-integration-tests.sh # start dexcli dev and run both integration suites
```

The integration suite starts and verifies Money Transfer, Order Processing,
Engagement, Microservice, Subscription, Failure Recovery, and AI Agent Flows.

The tests use server-zd by default. `DEX_INTEG_ENGINE=zd` remains accepted. Set `DEX_SERVER_ZD_BINARY` to reuse a built `dex-server-zd`.

The Go examples support `./run-e2e-tests.sh --keep-running` to leave Dex running
after E2E tests for manual HTTP exploration.

## Products

- [Money transfer](./src/products/money-transfer)
- [Order processing](./src/products/order-processing)
- [Microservice orchestration](./src/products/microservices)
- [Engagement](./src/products/engagement)
- [Subscription](./src/products/subscription)
- [User onboarding process](./src/products/signup)
- [Job posting](./src/products/job-post)
- [Deal DSL](./src/products/deal-dsl)
- [Customer refund](./src/products/customer-refund): a manager approval Action, a retried refund, Time Travel, and payload encryption; `/products/customer-refund/manager-approval/{start,decide,describe}` on the shared server, plus its own Worker and commands. Stop the shared server before you run its own Worker.
- [AI Agent](./src/products/ai-agent)
- [Agent harnesses](./src/products/agent-harnesses): one order-support agent per agent framework, and a [sandbox coding agent](./src/products/agent-harnesses/README.md#sandbox-coding-agent) on Daytona
- [Quick Start](./quick-start): the code for the docs Quick Start: charge, wait on a Timer, then ship; a separate npm package
- [Slack thread agent](./slack-thread-agent): Slack Connector Triggers start one agent session per thread and send each reply to it once while Dex Server keeps its request ID; a separate npm package
- [Codec server](./codec-server): a deployable payload encryption codec server for Dex Web and dexcli, not a Worker; a separate npm package

## Patterns

Under [`src/patterns/`](./src/patterns):

- [Control Long-Running Work: change the batch size or stop a record backfill](./src/patterns/control-long-running-work)
- Cron schedule
- Drain internal / externally published channels
- Manual recovery
- Parallel Steps (static / dynamic / await / first win)
- Parallel SubFlows (basic / long-lived parent / short-lived parent / partitioning / back pressure)
- [Polling an external job in one long-running Step](./src/patterns/polling)
- [Polling the same job with a WaitFor Timer](./src/patterns/polling-with-timer)
- [Failing fast on a permanent provider error](./src/patterns/fail-fast)
- Failure recovery (saga)
- Reminders
- Inactiveness Tracker Timer
- [Idle Timer with Resolution](./src/patterns/inbound-event-loop)
- [Entity Flow customer accounts](./src/patterns/entity-flow)
- [Entity Store user profiles](./src/patterns/entity-store) ([PostgreSQL setup](../entity-store))
- Timeout handling
- Wait for Step completion

## Primitives

Seven minimal examples under [`src/primitives/`](./src/primitives/): step,
attribute, channel, timer, rpc, subflow, and client-apis.

## Decorator-free RPCs with Node.js type stripping

[`decorator-free-rpc/`](./decorator-free-rpc) is a separate package with one
Flow whose RPC methods are declared with `declareRPCMethod` instead of `@rpc`.
It runs under `node --experimental-transform-types` on Node.js 22 and 24 with no
build step. Plain `node main.ts` also works on Node.js 22.18 and later and on
Node.js 24, which strip types by default. Node.js 26 removes
`--experimental-transform-types`. The package's `tsconfig.json` sets
`erasableSyntaxOnly`, so its TypeScript needs only type stripping:

```bash
dexcli dev
cd examples/typescript/decorator-free-rpc
npm install
npm start
```

`./run-with-dexcli-dev.sh` starts its own `dexcli dev` and runs the same file.
The package installs the published `@superdurable/dex` 1.35.0, the first
release that includes `declareRPCMethod`.
