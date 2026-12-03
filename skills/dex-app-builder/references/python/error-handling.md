# Python error handling

## Error layers

| Layer | Python form | Who handles it |
| --- | --- | --- |
| Application failure in `wait_for`, `execute`, or `handle_timeout` | any raised exception | Dex: Step retry, then the failure route or Flow failure |
| Application failure in an RPC handler | any raised exception | the RPC's caller; Dex does not retry it |
| Dex outcome of a Client call | a `DexServiceError` subclass | the caller, by type |
| Local definition or mapping defect | `FlowDefinitionError`, `ValueMappingError`, `ValueError`, `TypeError` | fix the code; do not retry |
| Caller cancellation or deadline | `asyncio.CancelledError`, `TimeoutError` | the caller |

Catch the narrowest type, never parse `str(error)`, and let unexpected defects
propagate.

| Exception | Meaning |
| --- | --- |
| `FlowAlreadyStartedError` | Flow already started |
| `FlowNotFoundError` | No readable run |
| `FlowNotActiveOrNotFoundError` | No active run accepted the call; does not tell whether the action happened |
| `FlowClosingError` | The Flow is closing; the request was not accepted |
| `RpcLockConflictError` | Lock contention; retry with bounded backoff |
| `LongPollTimeoutError` | A long poll expired; the Flow still runs; call again |
| `RequestTimeoutError` | The caller's request timeout expired; the Flow did not fail |
| `WorkerInvocationError` | The Worker handler failed; see `worker_error_type` and `worker_error_detail` |
| `ChannelMessageNotFoundError` | The message is no longer pending |
| `AttributeMapNotLoadedError`, `ChannelMessagesNotLoadedError` | The handler read a map instance or pending messages it did not load |
| `DexServiceError` | Base of every remote Dex outcome; has `code`, `sub_status`, `detail`, `operation`, `flow_id` |

`DexServiceError` subclasses `RuntimeError`, as do local SDK defects, so never
catch `RuntimeError` in place of a specific type. Catch `DexServiceError`
itself only where every remote outcome gets one policy, such as a best-effort
external `write_stream`.

## Start a Flow idempotently

```python
from dataclasses import dataclass

from dex import (
    AsyncClient, Flow, FlowAlreadyStartedError, IdReusePolicy, StartFlowOptions,
)


@dataclass(frozen=True)
class SignupRequest:
    request_id: str
    email: str


class SignupConflictError(Exception):
    pass


async def start_signup(
    client: AsyncClient, flow: Flow[SignupRequest], request: SignupRequest
) -> str:
    options = StartFlowOptions(
        request_id=f"signup-{request.request_id}",
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
    )
    try:
        return await client.start_flow(flow, f"signup-{request.email}", request, options)
    except FlowAlreadyStartedError as error:
        raise SignupConflictError(request.email) from error
```

Keep `request_id` and `ignore_already_started=True` the same on every retry
of one logical start; a `None` `request_id` gets a fresh ID per call.

## Closed-Flow races and query-only reads

- `describe_flow(flow_id)` returns `FlowInfo` with `flow_id`, `run_id`,
  `flow_type`, `status`, and `started_at`; compare `status` with `FlowStatus`
  members such as `FlowStatus.COMPLETED`.
- At a query-only boundary, map `FlowNotActiveOrNotFoundError` or
  `FlowNotFoundError` to not found. `get_attributes` raises only
  `FlowNotFoundError`.

## Recovery and attempt progress

```python
from dex import Context, Step, StepAttemptProgress, StepDecision, force_fail, graceful_complete


class ReconcilePayment(Step[SignupRequest]):
    def execute(self, context: Context, input: SignupRequest) -> StepDecision:
        failure = context.recovery_error
        if failure is None:
            return force_fail("recovery Step reached without a failure")
        if failure.attempt_progress is StepAttemptProgress.NOT_STARTED:
            return graceful_complete("payment never attempted")
        return graceful_complete(f"reconcile payment for {input.request_id}")
```

- `context.recovery_error` is `RecoveryErrorInfo` with `detail`,
  `error_type`, and `attempt_progress`, or `None` outside a recovery path.
- Python has no time-limit predicates.

## Retry ownership

- `raise retry_after(seconds, cause)` sets the next retry delay when the
  application knows it, such as a provider rate-limit hint.
- Every Context call can raise. Let it propagate.

## Client Attribute read errors

| Exception | Cause |
| --- | --- |
| `FlowNotFoundError` | No Flow, or the latest run is being purged |
| `FlowDefinitionError` | No registered Flow declares a matching definition (raised before any request) |
| `ValueError` | Empty Flow ID, no reads, a duplicate read, or an invalid server response |
| `TypeError` | A read that is not an `Attribute` or `AttributeMapInstance`, such as a bare `AttributeMap` |
| `ValueMappingError` | A stored value cannot be decoded as its value type |
| `DexServiceError` | Another service or large-value load failure |

On any error the call returns no values.
