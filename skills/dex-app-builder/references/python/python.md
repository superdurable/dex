# Python

Open the Python page for the task:

| Task | Page |
| --- | --- |
| Define Flows, Steps, state, RPCs, waits, Client calls | [primitives](primitives.md) |
| Apply a design pattern | [patterns](patterns.md) |
| Client boundaries, StartFlow, recovery, retries | [error handling](error-handling.md) |
| Real-server tests | [testing](testing.md) |

## Version and API details

Find the installed SDK version before you rely on an API detail:

```bash
python -c 'import importlib.metadata; print(importlib.metadata.version("dex-python-sdk"))'
```

Parameters, defaults, limits, and version differences are in the
[Python SDK reference](https://docs.superdurable.io/reference/python/) (select
that minor in the sidebar) and the installed `dex` docstrings; the installed
package wins. Never invent an API; check the docstrings or the
[Python examples](https://github.com/superdurable/dex/tree/main/examples/python).
The PyPI package `dex-python-sdk` imports as `dex`; pin an exact version.

## Choose async or sync

Pick one surface per process and match the whole call chain.

| | Async | Sync |
| --- | --- | --- |
| Client | `AsyncClient` (await every call) | `Client` |
| Worker | `AsyncWorker` (await `start` in a task) | `Worker` (`start` on a thread) |
| Registry | `Registry(flows, allow_async_handlers=True)` | `Registry(flows)` |
| Step handler | `async def execute(self, context: AsyncContext, input: T) -> StepDecision`; plain `def` handlers also run | `def execute(self, context: Context, input: T) -> StepDecision`, or a generator that yields `StepOutput` |
| Heartbeat | `await context.heartbeat(value)` | `yield heartbeat(value)` |
| Stream write | `stream.write(context, value)`, not awaited | `yield stream.write(context, value)` |
| RPC handler | `def` or `async def`, annotated with `Context` | `def`, annotated with `Context` |

- Without `allow_async_handlers=True`, the Registry rejects every `async def`
  Step, RPC, or timeout handler.
- An async Step annotates its context as `AsyncContext`; async RPCs and
  timeout handlers keep `Context`.
- Name handler parameters `context` and `input`; pyright rejects a renamed
  override parameter.
- The base `execute` is sync, so mark an async override
  `async def execute(  # type: ignore[override]`.
- A sync generator Step is typed `Generator[StepOutput, None, StepDecision]`.
  It must `yield` every heartbeat and Stream output; an unyielded output never
  reaches Dex. It `return`s the decision, never yields it:

  ```python
  def execute(self, context: Context, input: Job) -> Generator[StepOutput, None, StepDecision]:
      for index, item in enumerate(input.items):
          process(item)
          yield heartbeat(index)
      return graceful_complete(len(input.items))
  ```

- An `execute` must not be an async generator; the Registry rejects it.
- Async handlers share one event loop. A blocking call (sync HTTP client,
  `time.sleep`, CPU loop) stalls every handler on the Worker; use async I/O or
  `asyncio.to_thread`.
- Never call the sync `Client` from an event-loop thread.

## Project shape and wiring

- Construct each Flow instance once, in one composition module, and pass that
  instance to `Registry` and to Client calls; another instance of the same
  class is not registered.
- Share one `Registry` and one `open_blob_cache(...)` between the Worker and
  the Client.
- Define each `Attribute`, `Channel`, and `Stream` once at module or class
  scope and return them from `get_persistence_schema`.

```python
import asyncio
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    Flow,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)


async def run_application(flows: list[Flow[object]], server_address: str) -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
    registry = Registry(flows, allow_async_handlers=True)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server_address,
            pull=PullWorkerOptions(max_concurrent_tasks=8),
        ),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        await serve_http_until_shutdown(client)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


async def serve_http_until_shutdown(client: AsyncClient) -> None:
    await asyncio.Event().wait()
```

The sync surface runs `Worker.start()` on a `threading.Thread` and calls
`worker.wait_pull_registered(timeout=...)` on the main thread; shutdown is the
same, with a thread join. See the
[async composition](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/app.py)
and the [sync composition](https://github.com/superdurable/dex/blob/main/examples/python/sync-python/sync_examples/app.py).

## Worker lifecycle

- `start` runs once per Worker and returns only after `stop`. Await its task
  (or join its thread); index and protocol failures surface there.
- Call `wait_pull_registered(timeout=...)` before serving traffic or retiring
  the old Worker; it raises `TimeoutError` on expiry. Probe later readiness
  with `pull_registration_state().is_ready`.
- Always close the Worker. Shut down in order: stop new requests, close the
  Worker and await its task, then close the Client and the cache, which
  draining handlers may still use.
- `PullWorkerOptions` sets `max_concurrent_tasks`, `reserved_rpc_tasks`, and
  the drain timeout; see
  [Python Workers](https://docs.superdurable.io/reference/python/workers).

## Authentication and TLS

- `ClientOptions` and `WorkerOptions` each take `credential` and
  `flow_service_tls`; set them on both.
- `FileCredential` reads a rotating bearer-token file. `ApiKeyCredential`
  exchanges an API key for tokens. A custom `Credential.token()` returns a
  string, or an awaitable for async callers.
- Without `FlowServiceTlsOptions` the connection is plaintext. See
  [server authentication](https://docs.superdurable.io/reference/server/authentication).

## Names, types, and payloads

- The default Flow type and Step type is the class name, so renaming a class
  changes it ([Flow](../core/flow.md)). Name each Flow class after its domain,
  such as `ApprovalFlow`, never just `Flow`. Flow types are unique within one
  Registry and Step types within one Flow; the module does not tell apart two
  classes with the same name.
- Override `get_flow_type` or `get_step_type` only to keep a production
  identity after a class rename, or to register several instances of one Step
  class, each with a distinct Step type.
- A generic Step whose input annotation is a `TypeVar` overrides
  `get_input_type` to return the concrete type, or `type(None)`.
- Type every payload concretely: frozen dataclasses, enums, `str`, `int`,
  `list[T]`. Avoid `Any`, lambdas, open handles, and mutable defaults (use
  `field(default_factory=...)`).
- Dataclass field names are the JSON wire names. Add new fields with
  defaults so open runs still decode.
- The JSON codec is lenient inside a dataclass field or container: a union
  keeps a value that matches no alternative as raw JSON, a nested `Literal` is
  not enforced, a type-variable field bound to a primitive type (such as
  `Result[int]`) keeps its raw JSON value, and a `float` field can hold an
  `int`. Validate those untrusted fields in application code.
- To match another SDK's JSON shape, use dataclass field metadata:
  `dex_json_name`, `dex_json_omit_default=True`, and
  `dex_json_format="rfc3339"` for Go-compatible timestamps. A custom codec goes
  in the `CodecRegistry` passed to `Registry`.
- Use `None` for no payload: `Step[None]`, `Channel("ready", type(None))`.
- An unset Attribute reads as its type's zero value (`0`, `0.0`, `False`) or
  `None`; it does not raise. Model "not set" explicitly when it matters.
- Writing `None` to an Attribute deletes it. A `None` Flow output reads as no
  output; return a result dataclass when that matters.

## Connectors

- Load the project configuration once at startup with the Connector SDK's
  `load_from_environment`, open each connection by its static name, and pass
  it to the operation's Step factory. Close connections and the project on
  shutdown. Never copy credentials into Flow state.
- Connector Steps are async: run them on `AsyncWorker` with
  `allow_async_handlers=True`.

## Dex Web metadata

The FDG 2.0 analyzer reads Python source. Use only the `dex:` directives and
options that the Flow visualization reference lists for Python; never invent
syntax. Put exactly one group line and one explanation line directly above
each local Step class:

```python
# dex:group group-id:lookup group-label:"Lookup"
# dex:explanation text:"Look up a catalog record."
class LookupRecord(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return graceful_complete(input)
```

Then run `dexcli visualize <flow-source> --json`. Keep Step objects in the
Flow file and Step types static; avoid reflection, `setattr`, and class
decorators other than `dataclass` and `final`. See
[Flow visualization](https://docs.superdurable.io/reference/web/flow-visualization).

## Python gotchas

- `asyncio.sleep` or `time.sleep` in `execute` is not a durable Timer; put
  business time in a `wait_for` Timer.
- Do not swallow `asyncio.CancelledError` or Dex exceptions to keep going.
- Map instance names are non-empty and contain no `/`.
- Do not use `del` to mark unused parameters.
