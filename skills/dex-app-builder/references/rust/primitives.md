# Rust primitives

Each Primitive's guarantees are in its core file, linked from
[SKILL.md](../../SKILL.md#mental-model). `use` lines are omitted below.

## Flow and Steps

```rust
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OrderRequest {
    pub order_id: String,
    pub amount_cents: i64,
}

#[derive(Default)]
pub struct OrderFlow {
    await_approval: AwaitApproval,
    charge_payment: ChargePayment,
    record_charge_failure: RecordChargeFailure,
}

impl Flow for OrderFlow {
    type StartInput = OrderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.await_approval)
            .and(&self.charge_payment)
            .and(&self.record_charge_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&ORDER_REVISION)
            .attribute_map(&ORDER_NOTES)
            .channel(&ORDER_APPROVALS)
            .stream(&ORDER_PROGRESS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure(APPROVE_ORDER, Self::approve_order)
            .function_without_input(GET_ORDER_STATUS, Self::get_order_status)
            .function(ADD_ORDER_NOTE.lock(ORDER_REVISION.lock()), Self::add_order_note)
            .procedure_without_input(CANCEL_ORDER, Self::cancel_order)
    }

    fn timeout_handler(&self) -> Option<FlowTimeoutHandler<Self>> {
        Some(Self::handle_timeout)
    }
}

#[derive(Default)]
struct AwaitApproval;

impl Step for AwaitApproval {
    type Input = OrderRequest;

    fn wait_for(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            ORDER_APPROVALS.for_one().with_id("approval"),
            Timer::by_duration(Duration::from_secs(24 * 3600)).with_id("approval-deadline"),
        ]))
    }

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        if context.has_any_timer_fired() {
            return Ok(StepDecision::force_fail("approval deadline expired"));
        }
        let approvers = ORDER_APPROVALS.condition_results(context)?;
        ORDER_STATUS.set(context, format!("approved by {}", approvers[0]))?;
        Ok(StepDecision::go_to(&ChargePayment, order))
    }
}
```

- The start Step's `Input` equals the Flow's `StartInput`.
- `wait_for` defaults to `Wait::skip_immediately()`; omit it when the Step
  needs no wait.

## Waits and Conditions

| Need | Rust |
| --- | --- |
| One Condition | `Wait::until(condition)` |
| First ready of several | `Wait::any_of([c1, c2])` |
| All of several | `Wait::all_of([c1, c2])` |
| First complete group | `Wait::any_combination_of([ConditionCombination::all_of([c1, c2]), ConditionCombination::all_of([c3])])` |
| No wait | `Wait::skip_immediately()` or the default `wait_for` |

- Condition factories: `CHANNEL.for_one()`, `for_n(n)`, `at_least(n)`,
  `at_most(n)`, `range(Some(min), Some(max))` (`Option<usize>` bounds);
  `CHANNEL_MAP.for_one(instance)` and friends; `Timer::by_duration(duration)`;
  `SubFlow::run(&child, input).map_err(HandlerError::from_error)?`.
- `.with_id("...")` names a Condition. Name every Condition inside
  `any_combination_of`, and a Timer that `skip_timer` targets with
  `TimerId::by_condition_id`. Elsewhere leave them unnamed; `execute` reads
  results through the accessors, never by ID.
- Read results in `execute` from the same invocation's `Context`:
  `CHANNEL.condition_results(context)?`, `context.has_any_timer_fired()`,
  `context.has_timer_fired(index)`, `SubFlow::condition_result(context)?`.

## Step decisions

| Decision | Rust |
| --- | --- |
| Next Step | `StepDecision::go_to(&Step, input)` |
| Fan out | `StepDecision::go_to_many(items.into_iter().map(\|item\| StepMovement::to(&Work, item)))` |
| End branch, Flow stays open | `StepDecision::dead_end()` |
| Complete after other Steps settle | `StepDecision::graceful_complete(output)` |
| Complete now | `StepDecision::force_complete(output)` |
| Complete if Channels empty, else fallback | `StepDecision::force_complete_if_channels_empty(output, fallback_movement, [QUEUE.when_empty()])` |
| Fail | `StepDecision::force_fail(reason)` |

- `StepMovement::to_with_options(&Step, input, options)` overrides options for
  one execution; put options every transition needs in `Step::options`.
- `.cancel_sibling_step(&Step)` cancels executions of that Step type scheduled
  by the same predecessor; `.cancel_step(&Step)` cancels every execution of it.
- A branch that can be canceled passes a check such as a closure over
  `context.is_cancelled()` into calls that can poll it; give other calls a
  short timeout.

## StepOptions

```rust
fn options(&self) -> StepOptions<Self::Input> {
    StepOptions::new()
        .execute_method_timeout(Duration::from_secs(30))
        .execute_retry(RetryPolicy::new().maximum_attempts(5))
        .execute_durability(StepDurability::Sync)
        .execute_lock(ORDER_STATUS.lock())
        .on_execute_failure_proceed_to(&RecordChargeFailure)
}
```

- Timeouts: `wait_for_method_timeout`, `execute_method_timeout`,
  `heartbeat_timeout`. The Server enforces a minimum heartbeat timeout.
- Retries: `wait_for_retry`, `execute_retry` with `RetryPolicy::new()`
  (`initial_interval`, `backoff_coefficient`, `maximum_interval`,
  `maximum_attempts`, `total_duration`). Bound retries whenever a recovery
  route must run.
- Raising only `execute_method_timeout` keeps the heartbeat deadline. A Step
  with a call that can stay silent longer than the heartbeat timeout sets `heartbeat_timeout` to at
  least that call's `execute_method_timeout`, or heartbeats from a loop of
  short calls, and bounds `execute_retry` with `maximum_attempts(n)` and
  `total_duration(d)` sized as in [step.md](../core/step.md#time-bounds).
  Defaults: [StepOptions reference](https://docs.superdurable.io/reference/rust/step-options#defaults).
- Failure routes: `on_execute_failure_proceed_to(&Recovery)` and
  `wait_for_failure(WaitForFailurePolicy::Proceed)`; see
  [error-handling.md](error-handling.md).
- Durability: `wait_for_durability` and `execute_durability` take
  `StepDurability::Default`, `Sync`, or `Async`. A Flow-wide default goes in
  `StartFlowOptions::new().config_override(FlowConfig::new().step_durability(...))`.
- Locks: `wait_for_lock` / `execute_lock` with `ATTRIBUTE.lock()` or
  `ATTRIBUTE_MAP.lock(instance)`.
- Loads: `wait_for_load_*` / `execute_load_*` for `attribute_map`,
  `attribute_map_instance(MAP.load(instance))`, `channel`, `channel_map`, and
  `channel_map_instance(MAP.load_messages(instance))`.

## Attributes

```rust
pub static ORDER_STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| {
    Attribute::new("order-status").indexed(AttributeIndex::keyword().with_key("keyword1"))
});
pub static EMAIL: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("email").sync_to_attribute_store());
static API_KEY: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("api-key").hard_delete_on_null());
pub static ORDER_NOTES: LazyLock<AttributeMap<String>> =
    LazyLock::new(|| AttributeMap::new("order-notes"));
```

- Handler access: `ATTR.get(context)?` returns `Option<T>`;
  `get_required(context)?` fails the handler when absent;
  `set(context, value)?`; `delete(context)?`. Maps add the instance:
  `ORDER_NOTES.get(context, "n1")?`, `set(context, "n1", value)?`,
  `map_size(context)?`, `all_instance_keys(context)?`.
- Index: `AttributeIndex::keyword()`, `full_text()`, `keyword_array()`,
  `int()`, `double()`, `bool()`, `date_time()`, each with a generic key such
  as `.with_key("keyword1")`.
- `sync_to_attribute_store()` projects to the Flow's Attribute Store
  (`FlowConfig::new().attribute_store_names(...)`). Serde field names of an
  AttributeMap struct become the store's columns; see the
  [Attribute Store reference](https://docs.superdurable.io/reference/server/attribute-store-sync).
- `hard_delete_on_null()`: registration rejects numeric and `bool` value
  types, indexes, and Store sync; wrap a numeric secret in a struct. Set it at
  start with `StartFlowOptions::new().initial_attribute(&API_KEY, value)`.
  `wait_for_attribute_match` rejects it. Do not read-modify-write it.
- Map instance keys are non-empty and contain no `/`.

## Channels

- Publish from a handler: `ORDER_APPROVALS.publish(context, value)?`,
  `CHANNEL_MAP.publish(context, instance, value)?`. The Client has no direct
  publish; publish through an RPC.
- With a load (`execute_load_channel(&QUEUE)` or `RPC.load_channel(&QUEUE)`):
  `pending_messages(context)?`, `find_pending_message(context, id)?`,
  `delete(context, message_id)?`, `size(context)?`.
- An RPC that deletes a message and must abort when it is missing uses
  `RPC.is_transactional()`.

## RPCs

```rust
pub const ADD_ORDER_NOTE: Rpc<OrderNote, i64> = Rpc::new("AddOrderNote");

impl OrderFlow {
    fn approve_order(&self, context: &mut Context, approver: String) -> HandlerResult<()> {
        ORDER_APPROVALS.publish(context, approver)
    }

    fn get_order_status(&self, context: &mut Context) -> HandlerResult<RpcResult<String>> {
        let status = ORDER_STATUS.get(context)?.unwrap_or_else(|| "new".to_string());
        Ok(RpcResult::new(status))
    }

    fn add_order_note(
        &self,
        context: &mut Context,
        note: OrderNote,
    ) -> HandlerResult<RpcResult<i64>> {
        ORDER_NOTES.set(context, &note.note_id, note.text)?;
        let revision = ORDER_REVISION.get(context)?.unwrap_or(0) + 1;
        ORDER_REVISION.set(context, revision)?;
        Ok(RpcResult::new(revision))
    }
}
```

Calling an RPC:

```rust
client.invoke_rpc(&flow_id, APPROVE_ORDER, "alice".to_string())?;
let status = client.invoke_rpc_without_input(&flow_id, GET_ORDER_STATUS)?;
```

| Registration | Handler signature |
| --- | --- |
| `function(RPC, Self::m)` | `fn(&self, &mut Context, In) -> HandlerResult<RpcResult<Out>>` |
| `function_without_input(RPC, Self::m)` | `fn(&self, &mut Context) -> HandlerResult<RpcResult<Out>>` |
| `procedure(RPC, Self::m)` | `fn(&self, &mut Context, In) -> HandlerResult<()>` |
| `procedure_without_input(RPC, Self::m)` | `fn(&self, &mut Context) -> HandlerResult<()>` |

- Registration options chain on the const: `.timeout(d)`, `.lock(ATTR.lock())`,
  `.is_transactional()`, `.load_attribute_map(&M)`,
  `.load_attribute_map_instance(M.load(i))`, `.load_channel(&C)`,
  `.load_channel_map(&CM)`, `.load_channel_map_instance(CM.load_messages(i))`.
- Call-time locks and loads go in `RpcInvokeOptions` with
  `invoke_rpc_with_options`. A read-modify-write of one map instance locks and
  loads the same instance:

```rust
client.invoke_rpc_with_options(
    flow_id,
    ADD_ORDER_NOTE,
    note,
    RpcInvokeOptions::new()
        .lock_attribute_map_instance(ORDER_NOTES.lock(bucket.clone()))
        .load_attribute_map_instance(ORDER_NOTES.load(bucket)),
)
```

- `RpcResult::new(output).then(StepMovement::to(&Step, input))` starts a Step.
  `.cancel_step(&Step)` cancels Steps Flow-wide; an RPC has no siblings.
- Keep RPC handlers short and free of external calls; start a Step for
  external work.

## Streams

```rust
pub static ORDER_PROGRESS: LazyLock<Stream<String>> =
    LazyLock::new(|| Stream::new("order-progress", 1 << 20));

// inside execute
let progress = ORDER_PROGRESS.buffered_text(context)?;
progress.write(format!("page {page} rendered"))?;
```

- `STREAM.write(context, value)?` sends one message. `buffered_text` and
  `buffered_text_with_options` batch text deltas such as model tokens. Create
  one writer per invocation and propagate its errors.
- Readers: `client.read_stream_with_timeout(flow_id, &STREAM, resume_token, timeout)`
  reads forward with long polling; `client.list_stream_messages(flow_id,
  &STREAM, page_size, before_page_token)` pages newest first. Start with an
  empty token and pass returned tokens back unchanged. A `page_size` outside
  the Server's range fails with INVALID_ARGUMENT; it is not clamped.
- External writers: `client.write_stream(flow_id, &STREAM, source, value)`.

## Timers

`Timer::by_duration(duration)` returns a durable Condition; `.with_id(...)`
names it. Never `thread::sleep` for business time; it holds a Worker slot.
`client.skip_timer(flow_id, StepExecutionId::of(&Step), TimerId::by_condition_id("..."))`
fires a pending Timer early.

## SubFlows

```rust
#[derive(Default)]
struct StartShipment;

impl Step for StartShipment {
    type Input = String;

    fn wait_for(&self, _context: &mut Context, order_id: Self::Input) -> HandlerResult<Wait> {
        let condition = SubFlow::run_with_options(
            &ShipmentFlow::default(),
            order_id,
            SubFlowOptions::new().timeout(Duration::from_secs(3600)),
        )
        .map_err(HandlerError::from_error)?;
        Ok(Wait::until(condition))
    }

    fn execute(&self, context: &mut Context, _order_id: Self::Input) -> HandlerResult<StepDecision> {
        let result = SubFlow::condition_result(context)?;
        let output: String = result.single_output().map_err(HandlerError::from_error)?;
        Ok(StepDecision::graceful_complete(output))
    }
}
```

- `SubFlow::condition_result_at(context, index)?` and
  `SubFlow::flow_id_at(context, index)?` read one of several children. Check
  `result.status()` before decoding output.
- Set the child timeout, timeout policy, and reuse policy explicitly in
  `SubFlowOptions`.

## Flow timeout handler

`timeout_handler()` returns `Some(Self::handle_timeout)`. Set the timeout with
`StartFlowOptions::timeout` and the policy with `timeout_policy`; configure the
handler's retries, locks, loads, and failure route with
`FlowTimeoutHandlerOptions` passed to `timeout_handler_options` (on
`StartFlowOptions` or `SubFlowOptions`).

```rust
fn handle_timeout(&self, context: &mut Context) -> HandlerResult<StepDecision> {
    ORDER_STATUS.set(context, "timed-out".to_string())?;
    Ok(StepDecision::force_fail("order deadline expired"))
}
```

## Heartbeats, cancellation, and invocation data

```rust
fn options(&self) -> StepOptions<Self::Input> {
    StepOptions::new().execute_load_attribute_map_instance(ORDER_NOTES.load("summary"))
}

fn execute(&self, context: &mut Context, pages: Self::Input) -> HandlerResult<StepDecision> {
    let progress = ORDER_PROGRESS.buffered_text(context)?;
    let first_page = context.last_heartbeat_value::<u32>()?.unwrap_or(0);
    for page in first_page..pages {
        if context.is_cancelled() {
            return Ok(StepDecision::dead_end());
        }
        thread::sleep(Duration::from_millis(100));
        progress.write(format!("page {page} rendered"))?;
        context.record_heartbeat_value(page + 1)?;
    }
    let summary = ORDER_NOTES.get(context, "summary")?;
    Ok(StepDecision::graceful_complete(summary.unwrap_or_default()))
}
```

- `record_heartbeat_value(checkpoint)?` or `record_heartbeat()?` within the
  heartbeat timeout; the next attempt reads `last_heartbeat_value::<T>()?`.
  Record a checkpoint only after the work it describes is done or safe to
  repeat.
- Check `context.is_cancelled()` between bounded units of work.
- `Context` also exposes `flow_id()`, `run_id()`, `step_execution_id()`,
  `attempt()`, and `first_attempt_at()` for logs and idempotency keys.
- `context.record_event(name, value)?` adds a business milestone to Flow
  history.
- `set_step_execution_local` in `wait_for` passes a value to `execute` of the
  same Step execution; `step_execution_local` returns an error when the key is
  absent.

## Client

| Need | Rust |
| --- | --- |
| Start | `client.start_flow(&OrderFlow::default(), flow_id, input)?` returns the run ID |
| Start with options | `client.start_flow_with_options(&flow, flow_id, input, StartFlowOptions::new()...)` |
| Idempotent start | `.request_id(stable_id).ignore_already_started(true)` |
| Call an RPC | `invoke_rpc`, `invoke_rpc_without_input`, and `*_with_options` |
| Read committed Attributes | `client.get_attributes(flow_id, (&ATTR, &MAP.instance(key)))?` |
| Wait for a value | `wait_for_attribute_match` / `wait_for_attribute_map_instance_match` with `AttributeMatch` |
| Wait for a Step | `client.wait_for_step_completion(flow_id, StepExecutionId::of(&Step), options)` |
| Wait for the end | `client.wait_for_flow_with_timeout(flow_id, timeout)` |
| Current status | `client.describe_flow(flow_id)` |
| Search | `client.search_flows(query, page_size)` |
| Stop | `client.stop_flow(flow_id, StopFlowOptions::cancel())` |
| Connectivity | `client.health_check()` |

- `stop_flow` returns `SdkError::FlowNotActiveOrNotFound` when no run is
  active and `SdkError::FlowClosing { .. }` while the Flow closes; treat both
  as already stopped. When the outcome matters, read the terminal state with
  `describe_flow` or the outcome Attribute.
- `start_flow` checks the Flow value's Rust type; pass any instance, such as
  `&OrderFlow::default()`.
- Wait options take `request_timeout`.
- `wait_for_flow*` returns a `FlowResult`; check `status()` before
  `single_output()`.

## Client Attribute reads

```rust
let (status, note) =
    client.get_attributes(flow_id, (&ORDER_STATUS, &ORDER_NOTES.instance("n1")))?;
let status = status.unwrap_or_else(|| "new".to_string());
```

- `reads` is a tuple of one or more reads; the result is a tuple of
  `Option<T>` in the same order. Use `(&ORDER_STATUS,)` for one value. The
  tuple size is bounded; for more values from one commit, use a read-only RPC.
- `MAP.instance(key)` selects a map instance for this call; it is a different
  type from `MAP.load(key)`, which is for handler loads.
- Each read must match the registered definition (name, kind, Rust value type,
  index, Store sync, hard-delete); reuse the Flow's statics.
- Retry a large-value `SdkError::ValueMapping` once.

## Patterns in Rust

Choose the pattern in [../core/patterns.md](../core/patterns.md). Example
modules are under [examples/rust/src](https://github.com/superdurable/dex/tree/main/examples/rust/src).

| Pattern | Rust shape | Example module |
| --- | --- | --- |
| Static parallel Steps | `go_to_many([StepMovement::to(&A, x.clone()), StepMovement::to(&B, x)])` | `patterns/parallel` |
| Dynamic parallel Steps | `go_to_many((0..n).map(\|i\| StepMovement::to(&Work, i)))` | `patterns/parallel` |
| Await all Steps | `JOIN.fork(context, branches, \|round\| StepMovement::to(&Await, round))?`; each branch returns `JOIN.end_branch(context, &round, result)`; the join Step waits `JOIN.for_all_branches(&round)`; register with `PersistenceSchema::join` | `patterns/parallel` |
| Partial join: first k of n | the join Step waits `JOIN.for_branches(&round, k)`, or `JOIN.for_first_branch(&round)`; `JOIN.for_remaining_branches(&round, received)` waits for the rest | `patterns/parallel` |
| First win | winner returns `.cancel_sibling_step(&Same)` | `patterns/parallel` |
| Parallel SubFlows | `Wait::all_of(conditions)` built from `SubFlow::run` | `patterns/parallel_subflows` |
| Polling with WaitFor Timer | `wait_for` returns a Timer; `execute` checks once and returns `go_to` to the same Step with the next round | `patterns/polling/timer` |
| Polling with long-running Step heartbeat | one long `execute` loop with heartbeat and bounded retry | `patterns/polling` |
| Cron, reminder, Idle Timer | Timer raced with Channels in `Wait::any_of` | `patterns/cron`, `patterns/reminders`, `patterns/inactiveness_tracker` |
| Idle Timer with Resolution | one Step waits on `Wait::any_of` over `replies.at_least(1)`, `resolutions.for_one()`, and a Timer, and loops back; closing Steps return `force_complete_if_channels_empty` on `replies` with a fallback to the waiting Step | [`control_patterns/inbound_event_loop`](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns/inbound_event_loop) |
| Execute recovery | `on_execute_failure_proceed_to(&Recovery)` | `patterns/recovery` |
| Fail fast on permanent errors | `execute` routes a confirmed permanent provider error instead of returning it | [`control_patterns/fail_fast`](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns/fail_fast) |
| WaitFor recovery | `WaitForFailurePolicy::Proceed` plus `context.wait_for_method_failed()` | `primitives/proceed_on_wait_failure` |
| Manual recovery | recovery Step waits on retry and skip Channels | `patterns/intervention` |
| Graceful timeout | `timeout_handler` plus `StartFlowOptions::timeout` | `patterns/timeout` |
| Drain internal Channel | side Step loops until a final marker | `patterns/drain_channels` |
| Drain external publishing | `force_complete_if_channels_empty(output, fallback, [Q.when_empty()])`; the controller starts with `.id_reuse_policy(IdReusePolicy::AllowIfNotRunning)`, a per-message `.request_id(...)`, and `.ignore_already_started(true)`; on `SdkError::FlowAlreadyStarted`, publish with `invoke_rpc_with_options` and `RpcInvokeOptions::request_id` where the installed SDK has it | `patterns/drain_channels` |
| Control Long-Running Work | RPCs write batch size and stop Attributes; each batch reads them first | `patterns/control_long_running_work` |
| Wait for Step completion | `wait_for_step_completion` after start | `patterns/wait_for_step_completion` |
| Wait for Attribute match | locked revision Attribute plus `wait_for_attribute_match` | `products/job_post` |
| Stream progress | `buffered_text` plus `read_stream_with_timeout` | `primitives/stream` |
| Entity Flow with Attribute Sync | long-lived RPC-driven Flow per entity | `patterns/entity_store` |
| Entity Flow | one long-lived Flow per entity, locked RPCs, Client reads | [`data_storage/entity_flow`](https://github.com/superdurable/dex/tree/main/examples/rust/src/data_storage/entity_flow) |
| Child Flows with business identity | a Step starts top-level child Flows with stable Flow IDs; children report back durably | [`control_patterns/child_flows_business_identity`](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns/child_flows_business_identity) |
| Chunked AttributeMap | bounded `current` instance plus immutable archives | `patterns/sequentially_chunked_attribute_map` |
| Hash-partitioned AttributeMap | stable hash picks a bucket; invocation lock and load | `patterns/hash_partitioned_attribute_map` |

An entity Flow with fallible background work registers the work and recovery
Steps with `StepList::empty().and(...)`, starts them from an RPC with
`RpcResult::new(out).then(StepMovement::to(...))`, and ends each with
`StepDecision::dead_end()` so the entity stays open.

### Drain an externally published queue

```rust
fn options(&self) -> StepOptions<Self::Input> {
    StepOptions::new().execute_load_channel(&EXTERNAL_QUEUE)
}

fn wait_for(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
    Ok(Wait::until(EXTERNAL_QUEUE.for_one()))
}

fn execute(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<StepDecision> {
    for item in EXTERNAL_QUEUE.condition_results(context)? {
        context.record_event("drained", item)?;
    }
    Ok(StepDecision::force_complete_if_channels_empty(
        "drained".to_string(),
        StepMovement::to(&DrainQueue, ()),
        [EXTERNAL_QUEUE.when_empty()],
    ))
}
```

### Polling an external job

Rules: [../core/patterns/polling-and-timers.md](../core/patterns/polling-and-timers.md#polling).

```rust
fn options(&self) -> StepOptions<Self::Input> {
    StepOptions::new()
        .execute_method_timeout(MAX_JOB_WAIT)
        .heartbeat_timeout(Duration::from_secs(60))
        .execute_retry(RetryPolicy::new().maximum_attempts(3).total_duration(MAX_JOB_WAIT))
        .on_execute_failure_proceed_to(&RecordJobFailure)
}

fn execute(&self, context: &mut Context, job_id: Self::Input) -> HandlerResult<StepDecision> {
    let mut reported = context.last_heartbeat_value::<JobState>()?;
    loop {
        let state = fetch_job_state(&job_id)?;
        match state {
            JobState::Succeeded => return Ok(StepDecision::graceful_complete(job_id)),
            JobState::Failed => return Ok(StepDecision::force_fail(format!("job {job_id} failed"))),
            JobState::Running => {}
        }
        if reported != Some(state) {
            reported = Some(state);
            context.record_event("job-state", state)?;
        }
        context.record_heartbeat_value(state)?;
        thread::sleep(POLL_INTERVAL);
    }
}
```

- A blocking call in a Rust handler cannot observe cancellation and keeps the
  Worker slot until it returns, so give each provider call its own timeout.
- Full example:
  [polling/flow.rs](https://github.com/superdurable/dex/blob/main/examples/rust/src/patterns/polling/flow.rs).
