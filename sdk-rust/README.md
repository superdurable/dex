# Dex Rust SDK

[Release notes](RELEASE_NOTES.md)

## Authentication

Set a credential on each Client and Worker when Dex authentication is enabled.
`FileCredential::new` reads a bearer token file at construction and checks for
rotation at most once per second. It trims surrounding whitespace. Missing,
unreadable, or empty files fail requests instead of sending a stale token.
The same credential can be shared across threads and across a Client and Worker.
Replace token files atomically by writing a temporary file and renaming it.
An empty or partial file fails closed, and failed pull streams back off for about
one minute. File checks are synchronous and briefly serialize callers; use a
local filesystem. Custom credentials should return a bare token promptly and
refresh slow sources in the background.

```rust
use std::sync::Arc;
use dex_sdk::{ClientOptions, FileCredential, WorkerOptions};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let credential = Arc::new(FileCredential::new("/var/run/secrets/dex/token")?);
    let client_options = ClientOptions::new().credential(credential.clone());
    let worker_options = WorkerOptions::new().credential(credential);
    Ok(())
}
```

The Client sends the token with every FlowService call. The Worker sends it with
FlowService calls, including startup synchronization and blob hydration, and
when each pull task stream opens. Reconnected streams use the current token.
Without a credential, the SDK sends no authorization metadata. The default
connection uses plaintext gRPC. Enable TLS to protect tokens on the network.

### gRPC message size

Clients and Workers receive gRPC messages up to 32 MiB by default, including
RPC responses, blob loads, and Worker task frames. Set
`ClientOptions::grpc_max_message_bytes` or `WorkerOptions::grpc_max_message_bytes`
to a positive byte limit to cap sends and receives. Zero uses the default
receive limit and leaves sends bounded by the server's receive limit. To carry
larger values, raise the SDK limit and the server's `api.grpcMaxMessageBytes`
and leave room for message metadata.

### TLS

Set `ClientOptions::flow_service_tls` and `WorkerOptions::flow_service_tls` independently
to reach a TLS endpoint, such as a server behind a TLS-terminating gateway. Omitting
this option preserves plaintext gRPC for local development. Setting it to
`FlowServiceTlsOptions::new()` enables TLS 1.2 or newer with certificate and
hostname verification. The endpoint must negotiate HTTP/2 through ALPN h2; both
http/1.1-only endpoints and endpoints without ALPN are rejected.

```rust
use std::sync::Arc;
use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, FileCredential,
    FlowServiceTlsOptions, Registry, Worker, WorkerOptions};
let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
    "/tmp/dex-tls-blobs", 64 * 1024 * 1024, 0,
)?)?);
let tls = FlowServiceTlsOptions::new()
    .additional_root_cas_pem(std::fs::read("/etc/dex/root-ca.pem")?);
let credential = Arc::new(FileCredential::new("/var/run/secrets/dex/token")?);
let registry = Registry::new();
let worker = Worker::try_new(registry.clone(), cache.clone(), WorkerOptions::new()
    .server_address("dex.example.com:443").flow_service_tls(tls.clone())
    .credential(credential.clone()))?;
let client = Client::try_new(registry, cache, ClientOptions::new()
    .server_address("dex.example.com:443").flow_service_tls(tls)
    .credential(credential))?;
client.health_check()?;
worker.start()?;
```

`additional_root_cas_pem` adds PEM certificates to native system trust; it never
replaces the system roots. Omit it for a certificate signed by a system-trusted
CA. Empty bytes also use system roots alone. A nonempty bundle must contain at
least one parsable certificate; unrelated or malformed blocks are skipped when
another certificate parses. Skipped malformed certificate blocks produce a
warning with their count. Roots are read at construction, without file watching.
Additional roots work even when the native trust store is empty or fails to load.
Native load errors produce a warning with their count; successfully loaded roots
remain usable. An empty combined trust store constructs successfully, but
connections fail verification.

`server_name` optionally overrides the address host for certificate verification,
SNI, and HTTP/2 `:authority`. It must be a nonempty DNS name or unbracketed IP
address without a port. An IP address requires a matching IP SAN and sends no SNI.
An override becomes the authority without a port, so a gateway must accept that name.
For example, `.server_name("dex.example.com")` sets a DNS override. An IPv6
override is bracketed in authority (`[::1]`), while certificate verification uses
the bare address. Without an override, authority retains the address host and port.

With TLS, `server_address` accepts `host:port`, `dns:///host:port`, and
`dns://authority/host:port`, including bracketed IPv6 hosts and ports 1–65535.
Signed ports and bracketed non-IPv6 hosts are rejected. DNS authority syntax is
accepted; tonic resolves the endpoint through the operating system resolver rather
than querying that authority. The authority is never used as the certificate name.

Invalid addresses, PEM bundles, or server names return `SdkError::InvalidArgument`
from `Client::try_new` or `Worker::try_new`. Connector construction failures return
`SdkError::Service` with the underlying causes. Connections open lazily, so
certificate, hostname, and handshake failures return service errors from the first Client call or
`Worker::start`.

Workers use these settings for startup, blob hydration, and every pull task stream.
`FileCredential`, `ApiKeyCredential`, and custom credentials continue sending bearer
tokens as call metadata. TLS options do not change the API-key token endpoint.

## Flow state I/O

Applications read and write Flow state through typed RPCs. The Client does not
expose direct Attribute writes, Channel publication, or pending-message
mutation. This keeps each external state transition behind a Flow-owned method.

`Client::get_attributes` reads committed Attribute values without an RPC. Pass
a tuple of 1 to 12 reads. Each read is an `Attribute` or an AttributeMap
instance selected with `AttributeMap::instance`. The call returns a tuple of
`Option<T>`, where `None` means the value is not set:

```rust
let (status, note) = client.get_attributes(flow_id, (&ORDER_STATUS, &NOTES.instance("n1")))?;
let status = status.unwrap_or_else(|| "new".to_string());
```

Use a one-element tuple, such as `(&ORDER_STATUS,)`, to read one value. The
Client sends one server request, so all values come from the same commit. No
Worker runs. The call reads the current run, or the latest run when no run is
open, and a closed run stays readable until it is purged. It sees only
committed state, not writes staged by a running RPC or Step. Hard-delete
Attributes are readable, and large values are resolved through the blob cache.
Every read must match a definition registered in the Client's `Registry`: the
same name, kind, Rust value type, index, `sync_to_attribute_store`, and
`hard_delete_on_null` settings. Otherwise the call returns
`SdkError::FlowDefinition` before it contacts Dex. A missing Flow returns
`SdkError::FlowNotFound`. `AttributeMap::load` results select instances for
handler loading and do not compile as reads.

An RPC can stage `channel.delete(context, message_id)`. Define it with
`Rpc::is_transactional()` when a missing ID must abort all other RPC writes.
Attribute locks already select transactional execution, while Channel deletion
requires the explicit option.

## RPC state loading

RPCs receive ordinary Attributes and all Channel size metadata by default.
AttributeMap entries and pending Channel messages are opt-in:

```rust
RpcList::new().procedure(
    Self::SNAPSHOT
        .load_attribute_map_instance(items.load("tenant-a"))
        .load_channel(&queued)
        .load_channel_map(&by_tenant),
    Self::snapshot,
)
```

Pass an AttributeMap or ChannelMap definition to its plural load method when
every current instance is needed. Use the singular instance methods for the less
common exact-instance case. A selected empty queue returns an empty vector;
reading an unselected map entry or pending-message snapshot returns a handler
error with type **dex_sdk::AttributeMapNotLoadedError**. An unselected pending-message
snapshot returns **dex_sdk::ChannelMessagesNotLoadedError**. Pending messages preserve FIFO
order and include the server-assigned message ID. The snapshot does not change
after the handler stages a publish or deletion.

Loading controls which data reaches the Worker. **is_transactional** controls
atomic commit and Channel deletion validation. Attribute locks add isolation
only among cooperating Steps and RPCs using the same lock. Write-only publish
and delete operations do not require loading.

### Invocation-time map instances

`RpcDefinition` remains the registration-time contract for timeout,
transactionality, locks, and fixed state loads. Use `RpcInvokeOptions` when the
caller chooses an exact map instance at runtime:

```rust
let options = RpcInvokeOptions::new()
    .lock_attribute_map_instance(profiles.lock(&partition_name))
    .load_attribute_map_instance(profiles.load(&partition_name));
let result = client.invoke_rpc_with_options(
    flow_id,
    CustomerDirectoryFlow::UPSERT_CUSTOMER_PROFILE,
    profile,
    options,
)?;
```

The Client unions, sorts, and deduplicates these selections with the registered
ones. Locking and loading are independent; read-modify-write handlers need both
for the same instance.

See the runnable [sequential chunking](../examples/rust/src/patterns/sequentially_chunked_attribute_map)
and [hash partitioning](../examples/rust/src/patterns/hash_partitioned_attribute_map)
patterns for complete call sites.

## Step and timeout-handler state loading

`StepOptions` provides the same five selections independently for `wait_for` and
`execute`: all AttributeMap instances, exact AttributeMap instances, Channels,
all ChannelMap instances, and exact ChannelMap instances. The methods receive
independent snapshots. Execute reads after the winning Wait consumes messages;
retries of one logical method call reuse its first snapshot.

`FlowTimeoutHandlerOptions` provides Execute-style timeouts, heartbeat detection,
retry, durability, Attribute locks, and the same state selections. Set it on
`StartFlowOptions` or `SubFlowOptions` only for a positive timeout using
`FlowTimeoutPolicy::Handler`. Exhausted retries may proceed to a registered
`Step<Input = ()>`; read the final failure with `Context::recovery_error`.

[![Rust SDK CI](https://github.com/superdurable/dex/actions/workflows/sdk-rust-ci.yml/badge.svg?branch=main)](https://github.com/superdurable/dex/actions/workflows/sdk-rust-ci.yml)

This workspace contains the synchronous Rust SDK, the shared DXBC BlobCache,
and the generated Rust protocol used by the native bindings.

The crates are:

- `dex-sdk`: strongly typed synchronous Client, Worker, Flow, Step, RPC, and persistence APIs.
- `dex-blob-cache`: transport-neutral, Go-compatible disk cache.
- `dex-blob-cache-jni`: Java 8-compatible binding containing only cache APIs.
- `dex-blob-cache-python`: PyO3 binding for the Python SDK.
- `dex-blob-cache-node`: Node-API binding for the TypeScript SDK.
- `dex-protocol`: generated Rust protobuf and gRPC protocol.

The architecture is defined in
[Multi-language Rust SDK Core](../docs/design/multi-language-rust-sdk-core.md).
The public Rust API is defined in
[Rust SDK User Interface](../docs/design/rust-sdk-user-interface.md).

The `dex-sdk` source layout follows the application developer's mental model:
Flows, Steps, Attributes, Channels, Streams, RPCs, timers, and waits each have dedicated
modules. Client, Worker, Registry, and each options family are separated as
their own entry points instead of being collected into infrastructure-oriented
files. Handler failures and SDK/service failures are also separate modules.

Single-condition waits read as `Wait::until(condition)`. `Wait::all_of` and
`Wait::any_of` remain available for aggregate conditions. Client failures use
domain-specific `SdkError` variants such as `FlowNotFound`, `FlowNotActiveOrNotFound`,
`FlowAlreadyStarted`, `RpcLockConflict`, and `WorkerInvocation` instead of
requiring callers to inspect transport metadata.
An update-class request rejected during Flow close cleanup returns
`SdkError::FlowClosing` with `ErrorSubStatus::FlowClosing`. Re-read the retained
terminal Flow state before deciding whether another action is needed.

`Wait::until`, `Wait::all_of`, and `Wait::any_of` use unnamed Conditions by
default. Do not add Condition IDs merely because a Condition is nested in one
of these waits. `Wait::any_combination_of` requires a non-empty user ID on every
Condition; a cloned Condition retains its identity and may be reused across
combinations.

`Client::wait_for_attribute_match` and
`Client::wait_for_attribute_map_instance_match` target the current run and
return the decoded matched value. Build a match with one of the six
`AttributeMatch` factories. String and bool support equality operators; integer
and double support every operator. JSON, bytes, null, non-finite doubles, and
invalid ordering return a local `InvalidArgument`. Every AttributeMap and ChannelMap instance must
be non-empty and must not contain `/`. `AttributeMap::map_size/all_instance_keys` include
buffered sets and deletes. The matching `ChannelMap` methods are RPC-only,
include buffered publishes, and omit empty instances. Keys are decoded and
sorted. Conditional completion is
`StepDecision::force_complete_if_channels_empty`.

Request IDs are optional for both waits. The Server does not read them for these
waits. `request_timeout` bounds the total SDK call across transport reattachments;
zero waits indefinitely. A caller disconnect releases its wait slot.


`Client::wait_for_flow` and `wait_for_flow_with_timeout` return a
`FlowResult` after hydrating every output-bearing completion. Use the
strict helper for a single-output Flow:

```rust
let output: OrderResult = client.wait_for_flow(flow_id)?.single_output()?;

let result = client.wait_for_flow(flow_id)?;
for completion in result.completions() {
    if completion.step_type == "ChargeCard" {
        let receipt: Receipt = completion.decode()?;
    }
}
```

The completion slice preserves server collection order, but parallel branch
order is not deterministic. No-output Flows return an empty slice;
`single_output` returns `SdkError::InvalidArgument` for zero or multiple
completions. Every terminal status returns a `FlowResult`; inspect `status`,
`error_type`, and `error_message` for unsuccessful completion.

To work with one exact run of a Flow ID, such as a child run whose run ID the
caller recorded, use `describe_flow_run(flow_id, run_id)`,
`get_flow_run_attributes(flow_id, run_id, reads)`,
`wait_for_flow_with_options` with `WaitForFlowOptions::run_id`, and the `run_id`
builder of `StopFlowOptions` and `RpcInvokeOptions`. They address that run even
when a newer run exists. A stop with a run ID never affects a newer run. A
closed run returns `FlowNotActiveOrNotFound` to a stop, and a missing run
returns the call's not-found error. Since 1.45.9.

SubFlows are normal, independently addressable Flows used as durable Conditions:

```rust
fn wait_for(&self, _context: &mut Context, input: ChargeInput) -> HandlerResult<Wait> {
    let condition = SubFlow::run(&ChargeFlow::new(), input)
        .map_err(|error| HandlerError::new(error.to_string()))?;
    Ok(Wait::until(condition))
}

fn execute(&self, context: &mut Context, _input: ChargeInput) -> HandlerResult<StepDecision> {
    let receipt: Receipt = SubFlow::condition_result(context)?
        .single_output()
        .map_err(|error| HandlerError::new(error.to_string()))?;
    Ok(StepDecision::graceful_complete(receipt))
}
```

`SubFlow::flow_id_at(context, index)` remains available for a running `any_of` loser.
`SubFlowOptions` configures timing, timeout policy, retry, initial target Attributes,
Flow config, Condition ID, and reuse. Parent completion does not cancel an unfinished SubFlow.

Existing-Flow reads (`describe_flow`, `get_attributes`, `wait_for_flow`, and
`time_travel`) use `FlowNotFound`; operations requiring a running Flow use
`FlowNotActiveOrNotFound`. Each remote variant owns a `ServiceError`, available through
`SdkError::service_error()`, with gRPC code, Dex sub-status, detail, operation,
Flow ID, and the original `tonic::Status` source. `WorkerInvocation` also owns
a `WorkerError` with the original worker code, type, and detail.

RPCs also use this error when the target Flow cannot be found, including query-only
reads. A query-only RPC without locks, transactional execution, durable effects, or
Server-forced Update routing can read a retained terminal execution. At that confirmed
read boundary, this error means no readable target was found; return the application's
missing or unavailable result directly, without a lifecycle probe, a short timeout, a
retry, or historical Step-output decoding. Preserve other service and Worker failures.
For mutations and active-only RPCs, the error can mean either missing or closed and does
not prove that the requested action succeeded. RPC success does not prove that the Flow
is active.

```rust
match client.invoke_rpc(flow_id, Orders::UPDATE, update) {
    Err(SdkError::FlowNotActiveOrNotFound { service }) => {
        eprintln!("{} failed for {:?}", service.operation(), service.flow_id());
    }
    result => result?,
}
```

`Registry::register` reports invalid definitions as `SdkError::FlowDefinition`.
Value conversion and invalid Step results use `ValueMapping` and
`InvalidStepResult`.

### Soft Flow timeout

A Flow registers its optional handler through `timeout_handler`. Its presence
makes a positive timeout use handler policy by default:

```rust
fn handle_timeout(&self, context: &mut Context) -> HandlerResult<StepDecision> {
    notify_expiration(context)?;
    Ok(StepDecision::force_complete("expired".to_string()))
}

fn timeout_handler(&self) -> Option<FlowTimeoutHandler<Self>> {
    Some(Self::handle_timeout)
}

let options = StartFlowOptions::new()
    .timeout(Duration::from_secs(30 * 60))
    .timeout_policy(FlowTimeoutPolicy::Handler);
```

`Fail` produces `FlowErrorType::FlowTimeout` and fails the Flow; `Cancel`
cancels it. The deadline and handler execution are preserved across Flow state
transfers. An absent or zero
timeout disables the feature.

## Rust SDK runtime

Flows bind their start input and every Step binds its own input at compile time:

```rust
use dex_sdk::{Context, Flow, HandlerResult, Step, StepDecision, StepList};

struct GreetingFlow {
    greet: Greet,
}

impl Flow for GreetingFlow {
    type StartInput = String;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.greet)
    }
}

struct Greet;

impl Step for Greet {
    type Input = String;

    fn execute(
        &self,
        _context: &mut Context,
        name: String,
    ) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(format!("Hello, {name}!")))
    }
}
```

`Client` calls block and return their final result. `Worker::start` serves until
another thread calls `Worker::stop`. Synchronous user handlers run on Tokio's
blocking executor, so they do not occupy gRPC I/O tasks. Long-running Step
handlers should emit heartbeats or Stream messages while polling
`Context::is_cancelled`. Cancellation becomes observable when the Worker
response stream closes.

### Worker diagnostics

Workers report errors and warnings through the `tracing` crate. Examples are a
disconnected or rejected task stream, a failed handler, and a failed RPC result.
The SDK prints nothing by itself. Install a `tracing` subscriber in your
application to see these events:

```rust
tracing_subscriber::fmt().init();
```

Without a subscriber, the Worker keeps its retry behavior but these events are
discarded.

### Pull mode

Run `start()` on a dedicated thread, then await `worker.wait_pull_registered()` to wait until
a Step-and-RPC slot and, when reserved, an RPC-only slot have registered once. Drop the future to
cancel waiting or wrap it in `tokio::time::timeout`. Concurrent callers and calls before startup
are safe. Before readiness, a permanent rejection without another registered stream returns
a service error whose `pull_registration_error()` accessor returns `PullRegistrationError`, preserving the slot kind and
original gRPC status. Startup failures and shutdown before readiness also wake waiters.
Completion stays latched, including after shutdown.

Use `worker.pull_registration_state().is_ready` for ongoing probes. Its queue snapshots expose
`queue`, `has_registered_stream`, and `last_permanent_error`. The retained `queue` field
contains `STEP_AND_RPC` or `RPC_ONLY`, identifying a slot kind rather than a queue. Readiness does not flap during
reconnects or transient errors. A permanent rejection without another registered stream makes
it false. Re-registration clears that slot kind's error; Stop does not reset readiness.

`PullWorkerOptions::stop_on_permanent_stream_rejection(true)` opts into draining and stopping
on such a rejection before or after readiness. The default is false, retrying indefinitely.
`start()` returns the service error after draining within the configured timeout
and waiting for cancelled handlers to return. Calling `stop()` afterward remains safe.

Workers use outbound task streams and need only an outbound connection to the
Dex Server. `WorkerOptions::new()` uses pull defaults. Set `WorkerOptions::pull`
to customize execution slots and shutdown. StartFlow and SubFlow
always use pull routing. UpdateFlowConfig leaves the Worker target unset and preserves the
existing Flow target.

```rust
let worker = Worker::try_new(
    registry.clone(),
    cache.clone(),
    WorkerOptions::new()
        .server_address("dex.example:8801")
        .pull(PullWorkerOptions::new()
            .max_concurrent_tasks(8)),
)?;
let client = Client::try_new(
    registry,
    cache,
    ClientOptions::new()
        .server_address("dex.example:8801"),
)?;
```

Each long-lived poll stream is one execution slot serving the Worker's sticky queue and
every registered Flow type. A fixed Worker, whose `min_open_slots` equals
`max_concurrent_tasks`, opens exactly `max_concurrent_tasks` streams. Since 1.45.8 the
default Worker is adaptive (see below): the task limit defaults to 100, and
`min_open_slots` defaults to `min(max_concurrent_tasks, max(reserved_rpc_tasks + 1, CPU count))`.
Before 1.45.8 the task limit defaulted to the CPU count and the Worker was fixed. Set
`min_open_slots` equal to `max_concurrent_tasks` to keep a fixed Worker, and set
`max_concurrent_tasks` to the CPU count to keep the earlier slot count. An idle slot is ready for work; a busy slot
executes its task and sends its final output before becoming ready again. The Worker
executes every assignment and never rejects work for capacity. Start fails with a
`FAILED_PRECONDITION` service error when the configured task limit exceeds the
`matching.maxConcurrentTasksCap` reported by the first registered stream. That stream
half-closes and drops any task already sent, so Dex returns it without consuming an
attempt. A lower limit reported after a later reconnect only logs a warning.
Since 1.45.7 this failure applies to an explicit `max_concurrent_tasks` of a fixed
Worker. A fixed Worker without `max_concurrent_tasks` opens one stream first, learns
the cap from its acknowledgement, and clamps its default to the cap with a
WARN log before it opens the other streams. Since 1.45.8 an adaptive Worker without
`min_open_slots` probes the same way, then derives `reserved_rpc_tasks` and
`min_open_slots` from the clamped limit; a cap of 1 gives one slot, no reserved RPC
slot, and a floor of 1.
The deprecated `idle_streams_per_queue` setting is still accepted and has no effect.

`min_open_slots` (since 1.45.7) below `max_concurrent_tasks` makes the Worker
adaptive. It keeps between `min_open_slots` and `max_concurrent_tasks` slot streams
open; both counts include `reserved_rpc_tasks`. It doubles its Step-and-RPC streams,
one batch at a time, when a task takes the last idle one. Every 30 seconds it
half-closes half of the idle surplus above the window's peak busy count plus 25%
headroom. An adaptive Worker clamps `max_concurrent_tasks` to the Server cap with a
WARN log. It treats `RESOURCE_EXHAUSTED` for a growth stream, or for a reconnect after
readiness, as a soft limit: no permanent error and no immediate retry. It retries when
one of its own registered streams ends, or at the next shrink window. While growth
batches keep being rejected, it sends at most one growth batch per window. It
counts handlers that still run after their stream ended against its capacity, so it
never registers a stream for a busy slot. `Worker::pull_slot_stream_state()` returns a
snapshot of the streams. The state machine is specified in
`docs/design/adaptive-worker-slot-streams.md`. The real-server tests in
`crates/dex-sdk/tests/integ/adaptive_slot_streams_test.rs` start their own
`dex-server-zd` from `DEX_SERVER_ZD_BINARY`; the `test-util` feature exposes their
`_for_test` timing hooks.
Flow type names must be unique within a Dex server.
The SDK sends an upstream Pong every 20 seconds while a task runs and stops before
its final frame. This interval is internal and needs no Worker option. An unregistered
Step or RPC is always rejected by name before its handler runs, allowing reassignment.
The generated app Worker ID uses the first nonempty `DEX_WORKER_INSTANCE`,
`POD_NAME`, or `HOSTNAME` value, or the system hostname (falling back to
`worker`), plus eight random base32 characters. An override must identify one
Worker process, change after restart, contain 1–63 ASCII letters, digits, dots,
underscores, or hyphens, and differ from every registered Flow type.

The Worker reconnects after stream failures and drains an active task before a
server-directed reconnect. After sending the final frame, that stream waits up
to `PullWorkerOptions::stop_drain_timeout` for the server to close it.
Registration failures back off. Incompatible Server protocols fail startup immediately. `Worker::start`
returns startup errors, while later polling failures are logged and retried.
A permanent registration error waits one minute. If the next attempt fails
transiently before registration, that retry also waits one minute; subsequent
transient retries resume at the five-second cap. A registered stream or a
server-directed reconnect resets backoff to 100 ms, with jitter on every retry.
The stream count of a fixed Worker stays equal to `max_concurrent_tasks` across load changes. Choose
this limit within `matching.maxConcurrentTasksCap` per app Worker ID and the available
`matching.maxStreams` budget on the Server.

`Worker::stop` immediately stops new handler starts. Idle streams half-close their
request side immediately. Busy streams let their handlers finish, send final output,
and then half-close. Task frames arriving after Stop are dropped without calling a
handler, including frames arriving after half-close. Each stream keeps reading until
the Server ends it. At the drain deadline (30 seconds by default), a stream whose
handler is still running and has not queued its final output is reset rather than
half-closed; its handler is cancelled, and Dex treats that task as one that may have run.
A stream whose final output is already queued still sends it and half-closes. A stream
whose last final output Dex has not yet acknowledged with a new task waits up to five
seconds past the deadline for the Server to end it, even after its handler returned, so
Stop can return up to five seconds after the deadline. Every other stream still open at the
deadline, including one blocked on a send, is reset. An idle stream that receives a
Server Reconnect half-closes instead. `Worker::start` waits for cancelled handlers to
return. Set
`PullWorkerOptions::stop_drain_timeout` to change the deadline. Handlers should check
`Context::is_cancelled` during interruptible work. A broken connection cancels its
handlers, and their outputs are never sent on a replacement connection. Any other local
stream failure, such as a task frame the Worker cannot decode, also resets the stream
instead of half-closing it.

#### Reserved RPC capacity

`reserved_rpc_tasks` selects slots that accept only RPCs. The remaining slots accept
Steps and RPCs. The Server routes each assignment to an eligible idle slot; the Worker
never declines a Step to preserve the reservation. When unset, one slot is reserved
if the resolved task limit and `min_open_slots` are both at least two, otherwise zero.
With `min_open_slots` unset as well, that is when the resolved task limit is at least two.
Set zero to let Steps use
all slots. With one slot and no explicit reservation, startup warns that RPCs may
wait behind long-running Steps. The reservation must be less than the resolved
`max_concurrent_tasks`; invalid values fail construction.

```rust
let pull = PullWorkerOptions::new().max_concurrent_tasks(8).reserved_rpc_tasks(2);
```

Readiness requires at least one registered Step-and-RPC slot and one registered
RPC-only slot when a reservation is configured. The deprecated
`Worker::pull_reserved_rpc_declines()` method remains available and always returns zero.

### Step retries and recovery

`RetryPolicy::total_duration` starts when Dex first hands the Step to a Worker. After
an attempt fails, Dex uses that elapsed budget to decide whether to retry. Expiration
does not end a running attempt.

`Context::recovery_error().attempt_progress()` reports the furthest progress across
all attempts of the failed method. `StepAttemptProgress::NotStarted` means the handler
did not run. `NotCompleted` means an attempt may have run, but none completed.
`Unspecified` comes from older Servers and must be treated like `NotCompleted`.

`StepDurability::Async` gives lower latency and faster individual Flows. Sustained
throughput is about the same as synchronous durability.

### Step progress and Streams

WaitFor and Execute handlers can send progress before returning:

```rust
if let Some(checkpoint) = context.last_heartbeat_value::<Checkpoint>()? {
    resume_from(checkpoint)?;
}
context.record_heartbeat_value(Checkpoint::Saved { offset })?;
events.write(context, Event::Imported { offset })?;
context.record_heartbeat()?;
```

`record_heartbeat_value` persists a typed checkpoint for the next Step method attempt.
`record_heartbeat` sends a heartbeat without a Value and clears the persisted details. A missing
Value and a null Value remain distinguishable by decoding `Option<T>`: the latter returns
`Some(None)`. Both durability modes preserve checkpoint values.

Each call blocks only when the Worker's single-frame output buffer is full. This bounded
backpressure preserves handler order without unbounded memory. `Stream::write` uses the same Step
response stream and may append repeatedly to the same Stream. It does not wait for a Stream Store
acknowledgment; storage rejection or failure is observable on Dex, not by the handler.
Flow timeout handlers and RPCs cannot send heartbeat or Stream progress.

Use an invocation-managed writer for text deltas:

```rust
let progress = THINKING.buffered_text(context)?;
progress.write(delta)?;
```

`buffered_text_with_options` accepts a `BufferedTextStreamOptions` interval and soft UTF-8 byte
threshold. Defaults are one second and 16 KiB. Invocation finalization sends the tail before the
final result or error. Empty buffers do not emit a message or heartbeat. Retry does not restore
unsent text or deduplicate emitted batches.

External writes remain unary. `Client::write_stream` requires a non-empty `source`, accepts `#`,
and appends every call even when a source repeats. Read messages return that metadata in
`StreamMessage::source`. Step writes use `#<stepExecutionID>`.

`Client::read_stream_with_timeout` moves forward one message at a time and can long-poll.
`Client::list_stream_messages` returns a non-blocking newest-first retained page. Pass the
registered typed `Stream`, a positive page size, and an empty token for the first page. Pass
`StreamMessagesPage::next_page_token` unchanged to read older messages until it is empty. The
server caps page size at 1000 by default. A trimmed anchor returns an empty page, and newer
concurrent writes do not enter an existing older-page chain.

### Canceling Step executions

A successful Step can cancel queued or active executions while continuing with
its normal decision:

```rust
Ok(StepDecision::go_to(&self.record_quote, quote)
    .cancel_sibling_step(&self.carrier_a)
    .cancel_sibling_step(&self.carrier_b)
    .cancel_step(&self.global_quote_timeout))
```

`cancel_step` selects every current execution of one registered Step type.
`cancel_sibling_step` selects only executions whose
`Context::from_step_execution_id()` matches the current execution. Chain the
builders to select multiple types; Flow-wide selection wins for the same type.
The Worker rejects unregistered Step types as invalid results.

Dex resolves one snapshot after the current execution succeeds. Completed,
already-canceled, and absent targets are no-ops. Next Steps created by that
decision are outside the snapshot. Dex immediately applies the next or close
action; late decisions, writes, retries, and recovery Steps are discarded.

`RpcResult::cancel_step` provides Flow-wide selection for RPCs. RPCs do not
support sibling selection because they have no Step execution lineage.

Opt an Attribute or AttributeMap into Attribute Store synchronization and
select Server-configured Stores for the Flow:

```rust
use dex_sdk::{Attribute, FlowConfig};

let email = Attribute::<String>::new("customer-email").sync_to_attribute_store();
let config = FlowConfig::new().attribute_store_names(vec!["profiles".into(), "audit".into()]);
```

Stores are asynchronous latest-state projections. Every enabled Attribute write
is sent to every selected Store. Deletion writes SQL `NULL`, and projection
failures do not roll back Flow Attributes. Omitting the builder preserves
current targets; passing an empty vector disables future synchronization while
retaining protocol presence.

Mark an Attribute or AttributeMap with `hard_delete_on_null` to keep short-lived
secrets, such as API keys, out of Flow history:

```rust
use dex_sdk::Attribute;

let api_key = Attribute::<String>::new("api-key").hard_delete_on_null();
```

Dex stores these values only in its blob store. Deleting the Attribute or
setting it to null permanently deletes the stored value, and the Attribute then
reads as absent. Handlers and Attribute reads receive values inline, and the SDK
never caches them in the local blob cache. Only string and object values,
including bytes, are supported. Registration rejects numeric and Boolean types,
an index, or `sync_to_attribute_store`. Every write also rejects values that
encode to numbers or Booleans. `wait_for_attribute_match` rejects hard-delete
Attributes, and Action conditions cannot read them. Writes require a Server with an enabled blob store and protocol
version 3 or later. The Worker checks the protocol at startup, and the Client
negotiates before its first service request. Each Flow keeps one stored
copy per Attribute key, so writes from failed attempts, concurrent writers, and
failed starts for a running Flow ID can affect the stored value. See the
`Attribute::hard_delete_on_null` documentation for every limitation.

## Blob cache

The shared cache keeps opaque payload bytes on disk and uses Stretto only for
metadata admission and eviction:

Serialized object values use wire encoding `json` for JSON and `raw` for raw bytes.
Internal Blob references are opaque. Hydration sends the owning Flow ID with
each reference, and SDK cache keys are isolated by `(flow_id, blob_ref)`.

```rust
use dex_blob_cache::{BlobCache, BlobCacheConfig};

let config = BlobCacheConfig::new("./blob-cache", 256 * 1024 * 1024, 10_000)?;
let cache = BlobCache::open(config)?;
let retained = cache.put("server-minted-blob-id", b"opaque bytes")?;
let cached_payload = cache.get("server-minted-blob-id")?;
if !retained || cached_payload.is_none() {
    // Keep using the freshly loaded bytes.
}
cache.close()?;
```

The calls are synchronous. Event-loop bridges must dispatch them through a
bounded blocking executor. Concurrent reads are supported; mutations and close
coordinate inside the cache. An orderly `close` does not delete committed
files, so they can be reused after restart; use `delete_all` before `close` for
ephemeral storage. The cache is not authoritative: policy rejection, a miss,
or a cache error must fall back to fresh server data.

Build the Java cache binding as an optimized native library:

```bash
cargo build --release -p dex-blob-cache-jni --locked
```

Build the Node cache binding and stage it into the TypeScript package:

```bash
cargo build --release -p dex-blob-cache-node --locked
# or from sdk-typescript:
npm run build:native
```

## Development

Rust 1.97 or newer is required.

Format and test the workspace:

```bash
make fmt
make lint
make test
make docs-check
```

`docs-check` denies missing rustdoc and rustdoc warnings for the hand-written
`dex-sdk` and `dex-blob-cache` public APIs, then compiles every documentation
example as a doctest. Generated protocol and language-binding crates are not
part of that public SDK surface. Generated HTML starts at
`target/doc/dex_sdk/index.html` and `target/doc/dex_blob_cache/index.html`.

Run the SDK integration suite against a fresh local `dexcli dev` stack:

```bash
./run-integration-tests.sh
```

The script creates its own Dex environment, ports, and BlobCache directory,
then removes the temporary state. It uses server-zd and pull Workers.
`DEX_INTEG_ENGINE=zd` remains accepted. Set `DEX_SERVER_ZD_BINARY` to reuse a
built `dex-server-zd`. Each Worker
synchronizes its registered Indexed Attributes before serving; failure or the default two-minute deadline aborts startup.

`tests/flow_service_tls.rs` also starts an isolated token-authenticated server-zd
behind a TLS proxy. Its certificates and private keys are generated at test time
with `rcgen`; no external certificate tool is required. Regular tests verify
construction errors and that additional roots preserve default trust.

### Measure integration coverage

Install `cargo-llvm-cov`, then run the same integration suite with Rust source
coverage:

```bash
cargo install cargo-llvm-cov --locked
./run-integration-tests.sh --coverage
```

Only the `integ` and `cross_sdk` integration test targets contribute execution
data. Test sources and dependencies are excluded from the report by
`cargo-llvm-cov`; coverage is reported for the production `dex-sdk` crate.

The LCOV report is written to `coverage/lcov.info`, and the browser report
starts at `coverage/html/index.html`. CI uploads the LCOV report with the
`sdk-rust-integration-pull` flag and retains the report as an Actions artifact.

## Releases

Publish `dex-sdk`, `dex-blob-cache`, and `dex-protocol` by creating a GitHub
Release whose tag is `sdk-rust/vX.Y.Z`. The release workflow stamps all crate
versions and internal registry requirements from the tag in its temporary
checkout, then publishes the crates in dependency order. No version-bump commit
is required before publishing.

The workflow also supports a manual validation run. Manual publishing is
restricted to `main` and requires the `CRATES_IO_TOKEN` repository secret.

## Server protocol compatibility

Worker startup calls `GetServerInfo`, negotiates the highest common protocol,
synchronizes Attribute indexes, and then starts pull polling. The Rust SDK protocol
interval is `[4,4]`. Missing information, invalid or disjoint intervals, and RPC
failures stop startup
before polling. The negotiated protocol is retained
for future protocol-specific paths. Client construction stays lazy and performs no
network I/O. Every Client negotiates before its first service request, regardless of
method. It caches success and incompatibility errors for its lifetime; transient
negotiation failures are retried on the next call. An unreachable Server returns the usual
service error with its gRPC code, for the Client and for `Worker::start`. A positive
request timeout on `wait_for_step_completion` or `wait_for_attribute_match` also bounds
negotiation; its expiry returns `SdkError::RequestTimeout`. Errors include the Server
version and required server-zd release. A Server that requires a newer protocol asks you
to upgrade the SDK instead. The diagnostic for an older Server includes the reported values:

```text
This SDK requires a Dex Server with protocol version 4 or later (server-zd newer than v0.1.16). The Server reports protocol versions <min>-<current> (server version <server_version>). Upgrade the Server before upgrading the SDK.
```

The diagnostic SDK version is compiled from Cargo package metadata. Release
stamping therefore updates both the crate artifact and its runtime value. The
artifact version does not affect compatibility.

## License

[Sustainable Use License 1.0](LICENSE), with legacy portions under their
original terms as described in [LEGACY_NOTICES.md](LEGACY_NOTICES.md).

## Search Flow runs

Searches return runs that match the query. Include `FlowType` when using shared
index slots, and keep the query and page size consistent across pages.
