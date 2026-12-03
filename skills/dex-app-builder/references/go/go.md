# Go

Read this page first for a Go Dex application. It gives the Go rules on top of
the core references.

| Task | Go page |
| --- | --- |
| Write Flows, Steps, state, RPCs, Streams, SubFlows, Client calls | [primitives](primitives.md) |
| Apply a design pattern | [patterns](patterns.md) |
| Classify errors, start idempotently, recover | [error handling](error-handling.md) |
| Test against a real Dex Server | [testing](testing.md) |

## Version and reference

Find the SDK version the project uses before you rely on an API detail:

```bash
go list -m github.com/superdurable/dex/sdk-go
```

Use that minor version of the [Go SDK reference](https://docs.superdurable.io/reference/go/).
The installed module's doc comments are the API authority:
`go doc github.com/superdurable/dex/sdk-go/dex.<Name>`.

- The import path is `github.com/superdurable/dex/sdk-go/dex`. Pointer helpers
  are in `github.com/superdurable/dex/sdk-go/dex/ptr`.

## Project shape

- Put Flow and Step definitions in domain packages, and compose every Flow in
  one registry package above them. Keep HTTP handlers and `cmd/` bootstrap
  outside Flow types.
- Inject business services through Flow constructors. A Flow passes them into
  its Step structs in `GetSteps`.
- Create one `blobcache.Cache` and one `dex.Registry` per process, shared by
  the Worker and the Client.
- A Step that starts or calls other Flows needs the Client, but the Client
  needs the Registry first. Pass a late-bound provider, such as
  `func() *dex.Client`, into the Flow constructor.
- The runnable layout is [examples/go](https://github.com/superdurable/dex/tree/main/examples/go):
  `primitives/`, `patterns/`, `products/`, `registry/`, and `cmd/server/`.

## Bootstrap

```go
type Application struct {
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

func StartApplication(flowServiceAddress string, cacheDir string, shipping ShippingService) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	registry, err := dex.NewRegistry([]dex.Flow{NewOrderApprovalFlow(shipping)})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{
		FlowServiceAddress: flowServiceAddress,
	})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: flowServiceAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	application := &Application{cache: cache, worker: worker, client: client, workerResult: make(chan error, 1)}
	go func() { application.workerResult <- worker.Start() }()

	startupContext, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startupContext); err != nil {
		return nil, errors.Join(err, application.Stop(context.Background()))
	}
	return application, nil
}

// Stop runs after the application stops admitting new requests.
func (application *Application) Stop(ctx context.Context) error {
	stopErr := application.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-application.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	clientErr := application.client.Close()
	return errors.Join(stopErr, runErr, clientErr, application.cache.Close())
}
```

`blobcache` is `github.com/superdurable/dex/blob-cache-go/blobcache`. The
runnable versions are the [pull Worker example](https://github.com/superdurable/dex/blob/main/examples/go/production/pull-workers/worker.go)
and the [examples bootstrap](https://github.com/superdurable/dex/blob/main/examples/go/cmd/server/dex/dex.go).

## Worker lifecycle

- `Worker.Start()` blocks until the Worker stops. Run it on a goroutine and
  keep its result.
- A Worker is one-shot. To replace it, build a new one over the same Registry
  and BlobCache, start it, and wait for its registration.
- Gate traffic on `WaitPullRegistered(ctx)` with a deadline. Serve readiness
  from `worker.PullRegistrationState().IsReady` plus application health.
- `Worker.Stop(ctx)` takes no new tasks and drains until the drain deadline,
  then cancels running handlers.
  Handlers must honor `ctx` cancellation.
- `PullWorkerOptions.MaxConcurrentTasks` is the slot count.
  `ReservedRPCTasks` keeps some slots for RPCs only. It is a `*int`; use
  `ptr.Any(0)` to opt out. Defaults are in the [Go Workers reference](https://docs.superdurable.io/reference/go/workers).

## Authentication and TLS

- Set `ClientOptions.Credential` and `WorkerOptions.Credential` separately;
  one credential value may serve both.
- `dex.FileCredential(path)` reads a rotating bearer-token file.
  `dex.APIKeyCredential(...)` exchanges an API key for tokens. A custom
  `dex.Credential` returns the current token for each call.
- Set `FlowServiceTLS` on each options struct for TLS. Nil keeps plaintext.

## Default Flow and Step type names

- The default type is the Go type name without its package or pointer:
  `*orders.OrderFlow` registers as `OrderFlow`. `NewRegistry` rejects two
  same-named Go types from different packages.
- Embed `dex.FlowDefaults` and the Step defaults. Do not implement
  `GetFlowType` or `GetStepType` for style, display labels, or a Dex Web
  mismatch. Exceptions:
  - A generic Flow or Step type has no default name. It must return one
    compile-time string.
  - After renaming the Go type of a production Flow or Step, return the exact
    type string open runs already use, read from the deployed registration or
    real runs.

## Types and payloads

- Definitions are generic and typed: `dex.DefineAttribute[T]`,
  `dex.DefineChannel[T]`, `dex.DefineStream[T]`, `dex.Step[IN]`,
  `dex.RPCResult[OUT]`.
- Payloads are JSON through `encoding/json`. Use structs with exported fields
  and `json` tags, not `any`. `json` field names are durable: add fields; never
  rename or repurpose one.
- Use `dex.None` for "no input" or "no output", and pass `nil` for it.
- A nil Attribute write deletes the Attribute. A nil Flow output is discarded.
- A value that must distinguish "omitted" from zero uses a pointer field,
  built with `ptr.Any(value)`.

## Connectors

- Go has the full Connector SDK.
- At startup, load the project configuration once with
  `projectconfig.LoadFromEnvironment(ctx)` from the Connector SDK's `sdkgo/projectconfig`.
  Open each connection with the connector package's generated
  `NewProjectConnection(project, "connection-name")`.
- `MapToOperationInput` is a pure function from the Step input to the
  provider input. Set `ResultAttribute` only when a path outside the
  transition chain must read the raw result.
- A Trigger's filter, Flow ID resolver, and input mapper are pure functions.
- Runnable example: the Slack Connector's
  [thread approval](https://github.com/superdurable/dex-connectors-library/tree/main/connectors/slack/go/examples/thread-approval).

## Go gotchas

- Define Attributes, Channels, Streams, and maps once at package scope. A
  definition carries identity.
- `GoTo(shipOrder{}, input)` selects the Step by type. The registered value,
  with its injected services, runs.
- Embed `StepDefaultsNoWaitFor[T]` only for a Step with no wait.
- Return every error from a Context operation: Attribute, Channel, Stream,
  heartbeat. A failed write did not commit.
- Match errors with `errors.As`; never parse error text.
- Do not coordinate durable work with goroutines, mutexes, channels, or maps.
- `time.Sleep` in `Execute` holds the attempt; sleep only between rounds of a
  heartbeating polling loop.
- Pass the caller's `context.Context` to Client calls, and bound Client waits
  with a deadline.
