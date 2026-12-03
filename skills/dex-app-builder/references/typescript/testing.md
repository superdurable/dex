# Testing TypeScript applications

Read [core testing](../core/testing.md) first. This page gives the TypeScript
harness.

## Harness

```typescript
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  Client, FlowAlreadyStartedError, IdReusePolicy, Registry, StepList, Worker,
  gracefulComplete, openBlobCache, stringCodec,
  type Context, type Flow, type Step, type StepDecision,
} from "@superdurable/dex";

class Greet implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "Greet";
  }

  public execute(_context: Context, name: string): StepDecision {
    return gracefulComplete(`greeted ${name}`);
  }
}

class GreetingFlow implements Flow<string> {
  private readonly greet = new Greet();

  public getFlowType(): string {
    return "GreetingFlow";
  }

  public getSteps(): StepList<string> {
    return StepList.startStep(this.greet);
  }
}

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

interface TestEnvironment {
  readonly client: Client;
  newFlowId(prefix: string): string;
}

async function withEnvironment(
  flows: readonly Flow<any>[],
  run: (environment: TestEnvironment) => Promise<void>,
): Promise<void> {
  const registry = new Registry(flows);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "dex-test-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await run({ client, newFlowId: (prefix) => `${prefix}-${randomUUID()}` });
  } finally {
    await worker.close();
    await client.close();
    blobCache.close();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
}

test("greeting completes and rejects a duplicate Flow ID", async () => {
  const greetingFlow = new GreetingFlow();
  await withEnvironment([greetingFlow], async ({ client, newFlowId }) => {
    const flowId = newFlowId("greeting");
    const options = { idReusePolicy: IdReusePolicy.DISALLOW };
    await client.startFlow(greetingFlow, flowId, "Ada", options);
    const result = await client.waitForFlow(flowId, 30_000);
    assert.equal(result.status, "completed");
    assert.equal(result.singleOutput(stringCodec), "greeted Ada");
    await assert.rejects(client.startFlow(greetingFlow, flowId, "Ada", options), FlowAlreadyStartedError);
  });
});
```

- Use `node:test` or the project's framework. Only test Flow IDs use
  `randomUUID()`; application Flow IDs derive from the business key.
- Give each environment its own `mkdtemp` BlobCache directory.
- Bound every wait, including any polling helper.

## Worker replacement and crashes

- A Worker starts only once. To replace one, start a new `Worker` with the
  same Flow instances and a new BlobCache handle first, then close the old one
  at a durable boundary. Never close a shared Worker.
- To act while a Step runs, have the fake resolve a `started` promise when
  called and await it with a deadline. Never sleep to guess.
- Fakes record every call and never deduplicate, so a test can count
  duplicate effects.
- `worker.close()` drains, so it cannot simulate a crash. Run the Worker in a
  child process (`child_process.spawn`) and kill it with `SIGKILL`
  mid-handler.

## Commands

Point `DEX_FLOW_SERVICE_ADDRESS` at an isolated `dexcli dev` with its own
ports and data directory.

```bash
cd examples/typescript
npm run typecheck
npm test
npm run test:integ
./run-integration-tests.sh
```

`npm run test:integ` needs a running Dex Server;
`./run-integration-tests.sh` starts its own. Harness:
[test/integ/environment.ts](https://github.com/superdurable/dex/blob/main/examples/typescript/test/integ/environment.ts).
