# TypeScript handbook

Read this page first for TypeScript application work. It gives TypeScript
rules only; concepts live in [core](../core/application.md).

| Task | Page |
| --- | --- |
| Write Flows, Steps, state, RPCs, Streams, SubFlows, Client calls | [primitives](primitives.md) |
| Apply a design pattern | [patterns](patterns.md) |
| Client boundaries, retries, recovery | [error handling](error-handling.md) |
| Verify against a real Dex Server | [testing](testing.md) |

## Version rule

Find the resolved SDK version with `npm ls @superdurable/dex`. API
signatures, defaults, units, and errors live in the TSDoc of the installed
`.d.ts` declarations and the
[TypeScript SDK reference](https://docs.superdurable.io/reference/typescript/)
for that minor. The installed declarations win over memory. Do not invent an
API they do not contain.

## Project shape

- Import everything from `@superdurable/dex`. The package is ESM only: use
  `"type": "module"` and `module`/`moduleResolution` `NodeNext`.
- Keep Flow and Step classes apart from HTTP controller modules.
- Construct every Flow instance once, in one registry module. Inject business
  services through Flow and Step constructors.
- Create one `Registry`, one `BlobCache`, one `Worker`, and one `Client` per
  process; the Worker and Client share the Registry and BlobCache.
- When a Step needs the Client, pass a provider such as `() => Client` to the
  Flow constructor and call it only inside Step and RPC methods. Flow and Step
  modules never import the Client or read it from a module-level variable.
- `@rpc` is a TC39 standard decorator. Keep `experimentalDecorators` off.
  Where the runtime cannot transform decorators, such as Node.js type
  stripping, use `declareRPCMethod` ([RPC](primitives.md#rpc)).

Runnable layout: [examples/typescript](https://github.com/superdurable/dex/tree/main/examples/typescript)
([registry](https://github.com/superdurable/dex/blob/main/examples/typescript/src/registry.ts),
[bootstrap](https://github.com/superdurable/dex/blob/main/examples/typescript/src/main.ts)).

## Wiring skeleton

`GreetingFlow` is any Flow class ([primitives](primitives.md#flow-and-step)).
Take sizes and timeouts from the application's configuration.

```typescript
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";

export async function startDexApplication(serverAddress: string, blobCacheDirectory: string) {
  const greetingFlow = new GreetingFlow();
  const registry = new Registry([greetingFlow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 30 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });

  // Call stop after the application stops admitting new requests.
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }

  return { greetingFlow, client, worker, stop };
}
```

## Names and types

- `Flow.getFlowType()` and `Step.getStepType()` are required and return a
  constant string. Renaming a class is safe only while these strings stay
  the same.
- Types are erased at run time; a `Codec<T>` is the runtime contract.
- Scalar wire values need an explicit codec: `stringCodec`, `booleanCodec`,
  `int64Codec` (`bigint`), `doubleCodec` (`number`), `bytesCodec`,
  `voidCodec`. An omitted codec means JSON, which decodes `null` as `null`;
  `voidCodec` and `optionalCodec(codec)` decode it as `undefined`. A Step with
  a `number` or `string` input sets `inputCodec`; an RPC with a scalar input
  or output sets `inputCodec` or `outputCodec`.
- Use `jsonCodec<T>({ typeName, decode })` for objects. Validate in `decode`
  when the data is untrusted or evolves.
- Millisecond options are plain numbers named `...Ms`.

## Handlers

- `execute`, `waitFor`, RPC handlers, and `handleTimeout` may be synchronous
  or return a Promise. Await every Promise you start; `void somePromise`
  hides rejections. A deliberately un-awaited Promise needs a rejection
  handler and a stated owner of its failure.
- A handler that records heartbeats takes `AsyncContext`, is `async`, and
  awaits `context.recordHeartbeat`; an unhandled rejection from it can
  terminate Node.js. RPC handlers get `Context` and cannot heartbeat.
- `Wait`, returned by `waitFor`, is not a Promise. Never `await` it.
- Synchronous CPU work blocks every handler of the Worker. Split long CPU work
  or move it out of process. Async work yields, so a Worker can serve a Flow
  or RPC its own handler calls.
- Pass `context.cancellationSignal` to abort-aware APIs.

## Worker lifecycle

- `await worker.start()` negotiates the protocol, syncs Attribute indexes, and
  fails for a Server that is too old, unreachable, or rejects the capacity.
  Then `await worker.waitPullRegistered({ timeoutMs })`.
- Probe later readiness with `worker.pullRegistrationState().isReady`.
- Use `worker.run()` instead of `start()` when a supervisor must observe a
  fatal stream rejection. Call only one of the two.
- `PullWorkerOptions.maxConcurrentTasks` is the slot count;
  `reservedRpcTasks` keeps slots for RPCs. A reserved slot cannot bypass an
  Attribute lock held by a Step.
- Shutdown order: stop admission, `worker.close()`, `client.close()`,
  `blobCache.close()`.

Settings: [TypeScript Workers reference](https://docs.superdurable.io/reference/typescript/workers).
Runnable: [pull-workers.ts](https://github.com/superdurable/dex/blob/main/examples/typescript/src/production/pull-workers.ts).

## Authentication and TLS

- Set `credential` in both `ClientOptions` and `WorkerOptions`:
  `FileCredential` (rotating token file), `ApiKeyCredential`, or a custom
  `Credential` returning the current token or a Promise of it.
- Set `flowServiceTls` in both. Omitted means plaintext gRPC; any value, even
  `{}`, means TLS.

## Connectors

- Use a Connector only when the catalog lists `typescript` for it and every
  operation and Trigger you need.
- Install `@superdurable/connector-<slug>` at the catalog's version.
- At startup call `await loadFromEnvironment()` from
  `@superdurable/connectors-sdk/projectconfig` once. Open each connection with
  the package's `newProjectConnection(project, connectionName)` and pass it to
  the operation's Step factory, such as `newSearchArticlesStep(...)`. Write no
  configuration loader of your own.
- A short-lived secret the Flow holds goes in a `hardDeleteOnNull()`
  Attribute ([primitives](primitives.md#attribute-and-attributemap)).

## Dex Web and the FDG analyzer

- `dexcli visualize` reads TypeScript source. Use only the `dex:` directives
  and options the
  [Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization)
  lists for TypeScript; never invent syntax.
- Put exactly one `// dex:group group-id:<id> group-label:"<Label>"` line and
  one `// dex:explanation text:"<one sentence>"` line directly above each
  local Step class, with no blank line in between.
- Keep Step objects in the Flow file, do not extend Step classes from another
  class, avoid dynamic Flow or Step field access, and return decisions
  directly instead of from helper functions.

## Gotchas

- Return the same Step instances from `getSteps()` on every call: create them
  once as Flow fields.
- Pass the exact registered Flow instance to Client methods.
- `syncToAttributeStore()` and `hardDeleteOnNull()` return a new definition.
  Register and use the returned object everywhere.
- In a handler, an absent Attribute reads as `0`, `0n`, or `false` for scalar
  numeric and Boolean codecs and as `undefined` otherwise.
  `client.getAttributes` returns `undefined` for absent values.

## Completion checklist

- [ ] Every Step reachable by `goTo`, `StepMovement`, failure routes, or
      cancellation is in `getSteps()`; every Attribute, Channel, and Stream is
      in `getPersistenceSchema()`.
- [ ] Scalar inputs and outputs have explicit codecs; untrusted objects use a
      validated `jsonCodec`.
- [ ] Every Promise is awaited. Heartbeats use `AsyncContext`.
- [ ] Startup waits for registration with a deadline and closes on failure.
