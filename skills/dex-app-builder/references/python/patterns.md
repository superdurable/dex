# Python patterns

## Pattern map

| Pattern | Python idiom | Example |
| --- | --- | --- |
| Static parallel | `go_to_many(StepMovement.of(WorkA, x), StepMovement.of(WorkB, x))` | [static](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/parallel/static_parallel_steps_flow.py) |
| Dynamic parallel | build `list[StepMovement[Any]]` from input, then `go_to_many(*movements)` | [dynamic](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/parallel/dynamic_parallel_steps_flow.py) |
| Await all | `go_to_many(*join.fork(context, builders, join_builder))`; each branch returns `join.end_branch(context, round, result)`; the join Step waits on `join.for_all_branches(round)` | [await](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/parallel/await_parallel_steps_flow.py) |
| First win | the winner returns `graceful_complete(x).with_canceling_sibling_steps(Loser)` | [first win](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/parallel/first_win_parallel_steps_flow.py) |
| Parallel SubFlows | one `SubFlow.run(child, request)` per request in `Wait.all_of` | [parallel-subflows](https://github.com/superdurable/dex/tree/main/examples/python/dex_examples/patterns/parallel-subflows) (basic, long- and short-lived parent, wait for half, partitioning, back pressure) |
| Polling with WaitFor Timer | `wait_for` returns `Wait.until(Timer.by_duration(...))`; `execute` checks once and returns `go_to` to the same Step with the next round | [polling with timer](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/polling-with-timer/polling_with_timer_flow.py) |
| Polling with long-running Step heartbeat | one long async `execute` loop; see below | [polling](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/polling/polling_flow.py) |
| Cron | `Wait.any_of(Timer.by_duration(...), trigger.for_one(), skip.for_one())` | [cron](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/cron/cron_schedule_flow.py) |
| Reminder | `Wait.any_of(Timer.by_duration(...), opt_out.for_one())` | [reminder](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/reminders/reminder_flow.py) |
| Idle Timer | `Wait.any_of(activity.for_one(), Timer.by_duration(...))` | [inactivity](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/inactiveness-tracker-timer/inactiveness_tracker_flow.py) |
| Idle Timer with Resolution | RPCs publish; one Step waits on `Wait.any_of(replies.at_least(1), resolutions.for_one(), Timer.by_duration(...))` and loops back to itself; closing Steps return `force_complete_if_channels_empty(output, StepMovement.of(AwaitInbound, reason), REPLIES)` | [inbound event loop](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/inbound-event-loop/support_ticket_flow.py) |
| Execute failure recovery | `StepOptions(...).on_execute_failure_proceed_to(Compensate)` | [recovery](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/recovery/failure_recovery_flow.py) |
| Fail fast on permanent errors | `execute` routes a confirmed permanent provider error instead of raising into retry | [fail fast](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/fail-fast/expense_reimbursement_flow.py) |
| WaitFor failure recovery | `StepOptions(wait_for_failure=WaitForFailurePolicy.PROCEED)`, then `context.wait_for_method_failed()` | [wait failure](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/primitives/proceed_on_wait_failure/proceed_on_wait_failure_flow.py) |
| Manual recovery | failure route to a Step waiting on operator Channels; `@rpc` methods publish | [intervention](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/intervention/manual_recovery_flow.py) |
| Graceful timeout | `FlowTimeoutPolicy.HANDLER` and `handle_timeout` returning a decision | [timeout](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/timeout/flow_graceful_timeout.py) |
| Internal Channel drain | `go_to_many` main and side Steps; the side Step waits on `channel.for_one()` | [internal drain](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/drain-channels/internal/drain_internal_channels_flow.py) |
| External publishing drain | accept by RPC; close with `force_complete_if_channels_empty(output, fallback, channel)`; the controller starts with `id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING`, a per-message `request_id`, and `ignore_already_started=True`; on `FlowAlreadyStartedError` it publishes to the run another start owns | [external drain](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/drain-channels/external_publishing/draining_channel_flow.py) |
| Control Long-Running Work | `@rpc` methods set batch size and stop Attributes; `execute` reads them before each batch | [control-long-running-work](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/control-long-running-work/record_backfill_flow.py) |
| Responsive Step completion | `wait_for_step_completion` for one named Step execution | [step completion](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/wait-for-step-completion/wait_for_step_completion_flow.py) |
| Responsive Attribute match | `wait_for_attribute_match` on a revision Attribute returns the matched value; reload other state with `get_attributes` | skeleton in [core patterns](../core/patterns/channels-and-updates.md#attribute-match) |
| Responsive Stream | `read_stream` long poll; resume with the token | [stream controller](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/primitives/stream/controller.py) |
| Entity Flow with Attribute Sync | `AttributeMap(..., sync_to_attribute_store=True)`; `@rpc` locks `map.lock(key)` | [entity store](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/entity-store/user_profile_flow.py) |
| Entity Flow | locked `@rpc` methods; Client reads | [entity flow](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/entity-flow/customer_account_flow.py) |
| Child Flows with business identity | a Step starts top-level child Flows with stable Flow IDs | [child flows](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/child-flows-business-identity/order_fulfillment_flow.py) |
| Sequentially chunked map | `RPCInvokeOptions(load_attribute_map_instances=(chunks.load(page),))` | [chunked](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/sequentially-chunked-attribute-map/chunked_subscriber_flow.py) |
| Hash-partitioned map | `RPCInvokeOptions` with `buckets.lock(bucket)` and `buckets.load(bucket)`; never Python's salted `hash()`, use a stable hash such as FNV-1a | [hash partition](https://github.com/superdurable/dex/blob/main/examples/python/dex_examples/patterns/hash-partitioned-attribute-map/customer_directory_flow.py) |

## Polling

```python
import asyncio
from dataclasses import dataclass
from datetime import timedelta
from enum import Enum

from dex import (
    AsyncContext, Context, RetryPolicy, Step, StepDecision, StepOptions, Stream,
    force_fail, graceful_complete,
)

POLL_INTERVAL = timedelta(seconds=2)
JOB_CALL_TIMEOUT = timedelta(seconds=10)
MAX_JOB_WAIT = timedelta(minutes=10)


class JobState(Enum):
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"


@dataclass(frozen=True)
class JobStatus:
    state: JobState
    result: str = ""


JOB_PROGRESS = Stream("JobProgress", JobStatus, 1 << 20)


class JobService:
    async def get_job_status(self, job_id: str) -> JobStatus:
        return JobStatus(JobState.RUNNING)


class RecordJobWaitFailure(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        failure = context.recovery_error
        detail = failure.detail if failure is not None else "unknown failure"
        return force_fail(f"waiting for job {input} failed: {detail}")


class AwaitJob(Step[str]):
    def __init__(self, jobs: JobService) -> None:
        self.jobs = jobs

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=MAX_JOB_WAIT,
            heartbeat_timeout=timedelta(minutes=1),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=MAX_JOB_WAIT),
        ).on_execute_failure_proceed_to(RecordJobWaitFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        reported_state = context.get_last_heartbeat_value(JobState)
        while True:
            status = await asyncio.wait_for(
                self.jobs.get_job_status(input), JOB_CALL_TIMEOUT.total_seconds()
            )
            if status.state is JobState.SUCCEEDED:
                return graceful_complete(status.result)
            if status.state is JobState.FAILED:
                return force_fail(f"job {input} failed")
            if status.state != reported_state:
                JOB_PROGRESS.write(context, status)
                reported_state = status.state
            else:
                await context.heartbeat(reported_state)
            await asyncio.sleep(POLL_INTERVAL.total_seconds())
```

- `asyncio.wait_for` bounds each awaited provider call, and cancellation
  reaches it at the `await`.
- A blocking call in a sync handler does not stop on cancellation and keeps
  its Worker slot. An async handler awaiting `asyncio.to_thread` can be
  canceled, but the call in the thread keeps running. Give such a client or
  I/O its own timeout.
- A sync Worker writes the same loop as a generator: `yield heartbeat(state)`,
  `yield JOB_PROGRESS.write(context, status)`, and `time.sleep(...)`.

## Python notes for the other patterns

- Await all: declare `Join("name", ResultType)` on the Flow and pass it to
  `PersistenceSchema.of`. Each branch builder is a `Callable[[JoinRound],
  StepMovement]`; the join Step reads `join.branch_results(context, round)`.
  A partial join waits on `join.for_branches(round, n)`. When the remaining
  branches keep running, the next round resets with
  `join.for_remaining_branches(previous_round, n)`; a cancelling join forks a
  new round instead.
- Canceled first-win losers and cancelling-join branches: an async handler's
  task is canceled, so re-raise `asyncio.CancelledError` after cleanup. A sync
  handler checks `context.is_cancellation_requested()` between bounded calls.
