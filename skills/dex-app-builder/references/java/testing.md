# Testing Java Dex applications

## Harness

Reuse the application's own bootstrap (Registry, BlobCache, Worker, Client).
Do not import `DexDevTestEnvironment`; it is not part of the published SDK.

```java
class OrderFlowIntegTest {
    private static OrderFlow orderFlow;
    private static DexRuntime dex;

    @BeforeAll
    static void startDex() throws Exception {
        orderFlow = new OrderFlow(new FakePaymentService());
        String serverAddress = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        dex = DexRuntime.start(
                serverAddress,
                Files.createTempDirectory("dex-cache").toString(),
                List.<Flow<?>>of(orderFlow, new ShipmentFlow()));
    }

    @AfterAll
    static void stopDex() throws InterruptedException {
        dex.close();
    }

    @Test
    void approvedOrderIsCharged() {
        String flowId = "order-" + UUID.randomUUID();
        dex.client().startFlow(orderFlow, flowId, new OrderRequest(flowId, 1200L));
        OrderFlow stub = dex.client().newRpcStub(OrderFlow.class, flowId);
        dex.client().invokeRPC(stub::approveOrder, "alice");

        FlowResult result = dex.client().waitForFlow(flowId, Duration.ofSeconds(45));
        assertEquals(FlowStatus.COMPLETED, result.getStatus());
        assertEquals(flowId, result.getSingleOutput(String.class));
    }
}
```

- `DexRuntime` is the bootstrap class from [java.md](java.md#worker-and-client-bootstrap).
- Use a temporary `BlobCache` directory per test run.
- Inject fakes for external services through the Flow constructor.
- Share one Worker per JVM, through a JUnit extension or `@BeforeAll`. A test
  that stops or kills a Worker uses its own.

## Waiting in tests

| Wait for | Use |
| --- | --- |
| Terminal result | `client.waitForFlow(flowId, timeout)`, then check `getStatus()` |
| A Step's commit | `client.waitForStepCompletion(flowId, StepExecutionId.of("X"), options)` |
| A stored value | `client.waitForAttributeMatch(...)` with a request timeout |
| A computed state | poll a read-only RPC until a deadline |

```java
private static void awaitStatus(String flowId, String expected) throws InterruptedException {
    OrderFlow stub = dex.client().newRpcStub(OrderFlow.class, flowId);
    long deadline = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    String lastStatus = null;
    while (System.nanoTime() < deadline) {
        lastStatus = dex.client().invokeRPC(stub::getOrderStatus);
        if (expected.equals(lastStatus)) {
            return;
        }
        Thread.sleep(100);
    }
    fail("order " + flowId + " stayed at " + lastStatus + ", expected " + expected);
}
```

## Scenarios in Java

- Worker replacement: start a new Worker with the same Registry, then stop the
  test's own Worker, never the shared one. A stopped Worker cannot start
  again; create a new one:

```java
Worker replacement = new Worker(registry, blobCache, WorkerOptions.newBuilder()
        .serverAddress(serverAddress)
        .build());
Thread replacementThread = new Thread(replacement::start, "dex-replacement-worker");
replacementThread.start();
replacement.waitPullRegistered(Duration.ofSeconds(30));
testOwnedWorker.close();
// assert the Flow continues, then close the replacement and join its thread
```

- Running Steps: have the fake count down a `CountDownLatch` when called and
  wait with `latch.await(timeout, unit)`; never sleep to guess that the Step
  started.
- Fakes record every call and never deduplicate, so a test can count
  duplicate effects.
- Timers: a Timer exists only after its `waitFor` commits, so an early
  `skipTimer` fails. Retry it until a deadline. Select the Timer with
  `TimerId.byConditionId` or `TimerId.byConditionIndex`:

```java
private static void skipApprovalDeadline(String flowId) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    DexServiceException lastFailure = null;
    while (System.nanoTime() < deadline) {
        try {
            dex.client().skipTimer(flowId, StepExecutionId.of("AwaitApproval"),
                    TimerId.byConditionId("approval-deadline"));
            return;
        } catch (FlowNotActiveOrNotFoundException closed) {
            throw closed;
        } catch (DexServiceException timerNotRegisteredYet) {
            lastFailure = timerNotRegisteredYet;
            Thread.sleep(100);
        }
    }
    throw new AssertionError("Timer approval-deadline of " + flowId + " was never registered", lastFailure);
}
```

## Running

- Start a local server with `dexcli dev`.
- Point the tests at the server with an environment variable and run them
  with the application's Gradle or Maven integration-test task.
- Fail, do not skip, when the server is missing in CI; start it in the CI job.
- The Dex repository's
  [Java integration tests](https://github.com/superdurable/dex/tree/main/examples/java/src/test/java/io/superdurable/dex/integ)
  show the shared-Worker extension.
