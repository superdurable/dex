# Java applications

| Task | Read next |
| --- | --- |
| Write Flows, Steps, waits, state, RPCs, Streams, SubFlows, Client calls | [primitives.md](primitives.md) |
| Handler failures, retries, recovery, Client exceptions | [error-handling.md](error-handling.md) |
| Integration tests against a real Dex Server | [testing.md](testing.md) |
| Choose a Flow shape | [../core/patterns.md](../core/patterns.md), then the pattern table in [primitives.md](primitives.md#patterns-in-java) |

## Version and API details

1. Find the resolved `io.superdurable:dex-sdk` version with
   `./gradlew dependencyInsight --dependency io.superdurable:dex-sdk` or
   `mvn dependency:tree`.
2. Open that minor in the
   [Java Developer reference](https://docs.superdurable.io/reference/java/)
   (left-sidebar version selector) for options, defaults, limits, and Javadoc.
3. Check its Server requirement in the
   [compatibility matrix](https://docs.superdurable.io/reference/).

Runnable examples: [examples/java](https://github.com/superdurable/dex/tree/main/examples/java).

## Project shape

- One Flow class per durable business process. Steps are nested classes of the
  Flow, so they can read the Flow's definition fields.
- Inject business dependencies through the Flow constructor; Steps reach them
  through the enclosing instance.

## Registration rules

- A Flow implements `Flow<StartInput>`. A Step implements `Step<I>`.
- `getSteps()` returns `StepList.startStep(first).otherSteps(...)` with every
  reachable Step: `goTo` targets, RPC movements, recovery Steps, and fallback
  movement targets. An RPC-only Flow returns `StepList.empty()` (the default).
- `getPersistenceSchema()` returns `PersistenceSchema.of(...)` with every
  definition the Flow uses.
- Create one Step instance per Step class, as a final field of the Flow, and
  return the same instances from `getSteps()` on every call.
- Build one `Registry` from every Flow the process starts or executes,
  including SubFlow children: `new Registry(List.<Flow<?>>of(orderFlow, shipmentFlow))`.
- Treat a registration failure as a startup failure.

### Names are durable identifiers

| Name | Default | Rule |
| --- | --- | --- |
| Flow type | simple class name | Name the class after its domain, such as `OrderFlow`. The package does not disambiguate two classes with the same simple name. |
| Step type | simple class name | Unique within the Flow. |
| RPC name | Java method name | Start with a verb: `getOrderStatus`. Use `@RPC(name = ...)` only to keep an old name. |
| Attribute, Channel, Stream names | the `define` argument | Stable strings; never derived from runtime data (use an AttributeMap or ChannelMap). |

Renaming a class changes its default Flow or Step type: override
`getFlowType()` or `getStepType()` with the old name, or keep the old class
registered until no open Flow can reach it. The same holds for definition
names, RPC names, and DTO field names.

### RPC classes

The Client builds an RPC stub by subclassing the Flow class without calling
its constructor. A Flow class with `@RPC` methods, and those methods, must not
be `final` (in Kotlin, declare both `open`). An `@RPC` method is `public`,
takes `Context` and at most one input, and returns `void` or `RPCResult<O>`.

### Definition objects

Define persistence objects as `public final` fields of the Flow (or
`static final` constants). Client calls that take a definition, such as
`getAttributes`, `waitForAttributeMatch`, and `writeStream`, need the exact
object the registered Flow returned from `getPersistenceSchema()`, such as
`orderFlow.orderStatus`. A second `Attribute.define(...)` with the same name is
a different object and fails with `FlowDefinitionException`. Builder calls
such as `hardDeleteOnNull()` and `syncToAttributeStore()` return a new object;
keep and register the returned one.

## Types and serialization

- `Step<I>.getInputType()` must return a concrete `Class<I>`. For
  `List<Order>`, wrap it in a named DTO or use `Order[].class`.
- Values cross the wire as Jackson JSON. Use records or DTOs with a
  no-argument constructor. Keep property names stable while open Flows can
  decode them; use `@JsonProperty` to keep a wire name when you rename a field.
- If you customize the `ObjectMapper`, set the same one on `ClientOptions` and
  `WorkerOptions`.
- Use `Void` for no input and pass `null`. Use wrapper types (`Integer`,
  `Long`) as type arguments.
- Writing `null` to an Attribute deletes it.
- Inside handlers, `Attribute.get` returns `null` for an absent value;
  `Client.getAttributes` returns `Optional`.

## Worker and Client bootstrap

```java
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private final CompletableFuture<Void> workerResult; // fails when start() throws
    // private constructor and accessors omitted

    public static DexRuntime start(String serverAddress, String cacheDirectory, List<Flow<?>> flows)
            throws InterruptedException, TimeoutException {
        Registry registry = new Registry(flows);
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable failure) {
                workerResult.completeExceptionally(failure);
            }
        }, "dex-worker");
        workerThread.start();
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, workerThread, workerResult);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException failure) {
            runtime.close();
            throw failure;
        }
        return runtime;
    }

    @Override
    public void close() throws InterruptedException {
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }
}
```

- `Worker.start()` blocks until the Worker stops. Run it on a dedicated thread
  and capture its failure; a startup failure must fail the service.
- Call `waitPullRegistered` before accepting traffic. It throws checked
  `InterruptedException` and `TimeoutException`; on `InterruptedException`,
  restore the interrupt flag.
- Use `worker.getPullRegistrationState().isReady()` for a readiness probe.
- `close()` (or `stop()`) drains running handlers. Call `DexRuntime.close()`
  after the service stops admitting requests.
- Share one disk `BlobCache` between Worker and Client, never one per request.
  Size its directory for active large payloads.
- `maxConcurrentTasks` bounds parallel handlers in this process. Reserved RPC
  slots and sizing are in the
  [Java Workers reference](https://docs.superdurable.io/reference/java/workers).

With Spring, expose `Registry`, `BlobCache`, `Worker`, and `Client` as beans
with `destroyMethod = "close"`, build the `Registry` from a `List<Flow<?>>`
bean, and start the Worker thread and wait for registration in a lifecycle
bean. See
[DexConfig.java](https://github.com/superdurable/dex/blob/main/examples/java/src/main/java/io/superdurable/dex/config/DexConfig.java).

## Dex credentials

When the Server requires authentication, set `credential(...)` on both
`ClientOptions` and `WorkerOptions`: the SDK's file-based credential for a
rotated token file, or its API-key credential. Share one credential instance
and close it only after every Client and Worker using it has closed. Options
are in the [Java Developer reference](https://docs.superdurable.io/reference/java/).

## Dex Web metadata

Put exactly one group line and one explanation line as `//` comments directly
above each local Step class, above its annotations. The group ID is
kebab-case; the explanation is one sentence:

```java
// dex:group group-id:lookup group-label:"Lookup"
// dex:explanation text:"Look up a catalog record."
class LookupRecord implements Step<String> {
    public Class<String> getInputType() { return String.class; }

    public StepDecision execute(Context context, String input) {
        return StepDecision.gracefulComplete(input);
    }
}
```

Use only the `dex:` directives and options the
[Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization)
lists for Java; never invent Java annotations or syntax for others.

## Java-specific rules

- There is no Java Connector SDK. Do not invent a Java loader for Dex Web
  Connector configuration. See [../core/connector.md](../core/connector.md).
- Never keep the `Context`, a `BufferedTextStream`, or loaded values in a
  field; they belong to one invocation.
