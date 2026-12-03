# Rust applications

| Task | Read next |
| --- | --- |
| Flows, Steps, waits, state, RPCs, Streams, SubFlows, Client calls | [primitives.md](primitives.md) |
| Handler errors, recovery, `SdkError` | [error-handling.md](error-handling.md) |
| Integration tests | [testing.md](testing.md) |
| Flow shape | [../core/patterns.md](../core/patterns.md), then [primitives.md](primitives.md#patterns-in-rust) |

## Version and API details

1. Find the resolved `dex-sdk` version in `Cargo.lock`, or run
   `cargo tree -p dex-sdk --depth 0`.
2. Open that minor in the
   [Rust Developer reference](https://docs.superdurable.io/reference/rust/)
   (left-sidebar version selector) for options, defaults, limits, the Rust
   toolchain, and the crate docs.
3. Check its Server requirement in the
   [compatibility matrix](https://docs.superdurable.io/reference/).

Never translate a Java annotation, Python coroutine, or Go option literally
into Rust. If the installed crate lacks a feature, say so.

Runnable examples: [examples/rust](https://github.com/superdurable/dex/tree/main/examples/rust).

## Crate shape

```text
src/
  orders/flow.rs        # schema statics, RPC consts, Flow, Steps
  orders/controller.rs  # Client calls at the service boundary
  orders/mod.rs
  registry.rs           # Registry composition
  main.rs               # BlobCache, Client, Worker, HTTP bootstrap
tests/
  order_integration.rs  # real Dex Server tests
```

- Controllers choose Flow IDs and request IDs.
- Dependencies (HTTP clients, repositories, an `Arc<Client>`) are Step struct
  fields, set in the Flow's constructor.

## Registration rules

- A Flow implements `Flow` with `type StartInput`; a Step implements `Step`
  with `type Input`.
- The Flow owns its Step values as fields. `steps()` borrows them:
  `StepList::start(&self.first).and(&self.second)`. List every reachable Step:
  decision targets, RPC movements, recovery Steps, and fallback movements. An
  RPC-only Flow keeps the default empty list; an RPC-driven Flow with Steps
  uses `StepList::empty().and(&self.work)`.
- `persistence()` returns `PersistenceSchema::new().attribute(&X).attribute_map(&Y).channel(&Z).channel_map(&W).stream(&S)`
  with every definition the Flow uses.
- `rpcs()` returns an `RpcList` binding each RPC const to a Flow method.
- `timeout_handler()` returns `Some(Self::handle_timeout)` when the Flow has one.
- Chain `register` calls and propagate the `SdkResult`:

```rust
pub fn create_registry() -> SdkResult<Registry> {
    Registry::new()
        .register(OrderFlow::default())?
        .register(ShipmentFlow::default())
}
```

- Register every Flow the process starts or executes, SubFlow children
  included. A registration error is a startup failure.
- If a Step needs the `Client`, build the Client's Registry first, then
  construct the Worker's Registry with the `Arc<Client>`. Never wire it in
  after construction.

### Names are durable identifiers

| Name | Default | Rule |
| --- | --- | --- |
| Flow type | last segment of the Rust type name | A domain name, such as `OrderFlow`, never `Flow`. The module path does not disambiguate two types with the same name. |
| Step type | last segment of the type name | Unique within the Flow. |
| RPC name | the string in `Rpc::new("...")` | Starts with a verb: `GetOrderStatus`, `ApproveOrder`. |
| Attribute, Channel, Stream names | the `new` argument | Stable, unique within the Flow. Use maps for dynamic keys. |

To rename a type while open Flows can reach it, override `flow_type()` or
`step_type()` with the old name, or keep the old type registered. Keep
definition names, RPC names, and serde field names the same way.

### Schema definitions

Define every Attribute, AttributeMap, Channel, ChannelMap, and Stream as a
module-level `static LazyLock<T>`, and each RPC as a `pub const`.

```rust
pub static ORDER_STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| {
    Attribute::new("order-status").indexed(AttributeIndex::keyword().with_key("keyword1"))
});
pub static ORDER_NOTES: LazyLock<AttributeMap<String>> =
    LazyLock::new(|| AttributeMap::new("order-notes"));
pub static ORDER_APPROVALS: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("order-approvals"));

pub const APPROVE_ORDER: Rpc<String, ()> = Rpc::new("ApproveOrder");
pub const GET_ORDER_STATUS: Rpc<(), String> = Rpc::new("GetOrderStatus");
```

- Reuse the static; never build a definition in a function per call.
- Builder calls (`indexed`, `sync_to_attribute_store`, `hard_delete_on_null`)
  consume and return the definition; put them inside the `LazyLock`.

## Types and serialization

- Every value that crosses Dex implements
  `Serialize + DeserializeOwned + Send + Sync + 'static`. Derive
  `Clone, Debug, Deserialize, Serialize` on DTOs.
- Use owned types at durable boundaries, never handles, clients, sockets, or
  references.
- Use `()` for no input or output, with the `*_without_input` and
  `procedure*` registrations, not `Option<()>`.
- When renaming a field, keep its wire name with `#[serde(rename = "...")]`;
  give an added field `#[serde(default)]`.
- Remove a value with `delete`. A value that serializes to JSON `null` also
  deletes, and a `null` completion output is discarded. Use an explicit result
  type when "no output" and "empty result" must differ.

## Worker and Client bootstrap

One process usually hosts one Worker, one Client, and one shared
`Arc<BlobCache>`. Wiring, readiness, shutdown, and rolling-deploy rules are in
[../core/application.md](../core/application.md).

```rust
pub async fn start_dex(
    server_address: &str,
    cache_directory: PathBuf,
) -> Result<DexRuntime, Box<dyn std::error::Error>> {
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_directory,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(server_address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Arc::new(Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(server_address),
    )?);
    let running_worker = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running_worker.start());
    let registered: Result<(), Box<dyn std::error::Error>> =
        match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await {
            Ok(result) => result.map_err(Into::into),
            Err(elapsed) => Err(elapsed.into()),
        };
    if let Err(error) = registered {
        worker.stop();
        if let Err(start_error) = worker_thread.join().expect("Worker thread panicked") {
            tracing::error!(error = %start_error, "pull Worker stopped");
        }
        return Err(error);
    }
    Ok(DexRuntime { client, worker, worker_thread: Some(worker_thread), cache })
}
```

Shutdown: `worker.stop()`, join the Worker thread and check its
`SdkResult`, then `cache.close()`.

- `Worker::start()` blocks until the Worker stops. Call it once, on a
  dedicated OS thread, and keep the `JoinHandle`. A start error fails the
  service.
- A Worker starts only once. To restart, build a new Worker over the same
  Registry and cache and wait for its registration.
- `wait_pull_registered()` is async. Await it inside `tokio::time::timeout`
  before reporting ready; outside async code, `block_on` it on a
  current-thread Tokio runtime.
- `worker.pull_registration_state().is_ready` is the readiness probe.
- Prefer `Worker::try_new` and `Client::try_new`; `new` panics on invalid
  options.
- Never open a `BlobCache` per request.
- `max_concurrent_tasks` bounds parallel handlers in this process. Reserved
  RPC slots and sizing are in the
  [Rust Workers reference](https://docs.superdurable.io/reference/rust/workers).
- Install a `tracing` subscriber at startup, such as
  `tracing_subscriber::fmt().init()`. Without one, Worker errors are invisible.

### Blocking calls

- Step and RPC handlers are synchronous. Do blocking I/O directly, bounded by
  the method timeout. Never spawn a future from a handler and drop it.
- Every `Client` method blocks. In async code, call it through
  `tokio::task::spawn_blocking`. `tokio::task::block_in_place` panics on a
  current-thread runtime (the `#[tokio::test]` default). See the `run_blocking`
  helper in
  [http_response.rs](https://github.com/superdurable/dex/blob/main/examples/rust/src/server/http_response.rs).

## Credentials

- With Server authentication, set `credential(Arc<dyn Credential>)` on both
  `ClientOptions` and `WorkerOptions`, sharing one `Arc`. Use
  `FileCredential` for a rotated token file, or
  `ApiKeyCredential::builder(token_url, server_id, api_key)` for an API key.
- `ApiKeyCredential` exchanges its first token in `build().await`, so a bad
  key fails before the Client or Worker exists. It refreshes on a background
  Tokio task; keep that runtime running. It needs the crate's default API-key
  feature.
- TLS and credential details: the
  [Rust Developer reference](https://docs.superdurable.io/reference/rust/) and
  the [Server authentication reference](https://docs.superdurable.io/reference/server/authentication).

## Dex Web metadata

Put exactly one group line and one explanation line as `//` comments, not
`///`, directly above each local Step struct. The group ID is kebab-case; the
explanation is one sentence:

```rust
// dex:group group-id:lookup group-label:"Lookup"
// dex:explanation text:"Looks up a catalog record."
struct LookupRecord;
```

Then run `dexcli visualize <flow-source> --json`.
Use only the `dex:` directives and options that the
[Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization)
lists for Rust; never invent Rust attributes or syntax for the others.

## What Rust does not have

- No Rust Connector SDK: do not invent a loader for Dex Web Connector
  configuration. See [../core/connector.md](../core/connector.md).
- The SDK does not propagate application tracing spans.

## Rust gotchas

- `StepDecision::go_to(&ChargePayment, input)` uses the Step value only for its
  type; a fresh unit-struct value works, but the type must be in `steps()`.
- Never store `&mut Context`, a `BufferedTextStream`, or loaded values in a
  Flow or Step.
- `SdkError`, `ErrorSubStatus`, and `StepAttemptProgress` are
  `#[non_exhaustive]`; every `match` needs a wildcard arm.
- There is no `From<SdkError>` or blanket `From<E>` for `HandlerError`. Use
  `.map_err(HandlerError::from_error)?` on `SdkResult` (such as `SubFlow::run`)
  and library results. `Context` and definition methods already return
  `HandlerResult`.

## Self-check

- [ ] Every local Step struct has one `// dex:group` and one `// dex:explanation` line, as in [Dex Web metadata](#dex-web-metadata).
- [ ] Definitions are `static LazyLock`; RPCs are `const`.
- [ ] Every reachable Step in `steps()`; every definition in `persistence()`.
- [ ] Worker on a dedicated thread; startup waits for registration and fails on error.
- [ ] Client calls stay off async executor threads; a `tracing` subscriber is installed.
- [ ] One shared `Arc<BlobCache>`; Worker stopped and joined, cache closed.
