# Failure handling patterns

Part of the [design patterns](../patterns.md).

## Failure handling

Use these when retries alone are not enough. Make compensation Steps idempotent, because Dex retries them. A compensation that exhausts its retries fails the Flow unless it has a failure route; add one when the Flow must record that outcome.

### WaitFor failure recovery

Derived from: [WaitFor and Execute](../../../SKILL.md#waitfor-and-execute).

A failure while establishing the wait is recoverable. Go folder: `primitives/proceed-on-wait-failure`.

```text
Lookup options: bounded WaitFor retry; WaitFor failure policy = proceed
Lookup.waitFor -> may fail (for example a check of Dex state or input, or a read-only, idempotent external call)
Lookup.execute(context, input)
    if context.waitForMethodFailed(): goTo(Recover, input)    // read context.recoveryError()
    else: normal path
```

Dex runs the same Step's Execute with unchanged input, and Execute decides the route.

### Execute failure recovery

Derived from: [WaitFor and Execute](../../../SKILL.md#waitfor-and-execute), [Commits](../../../SKILL.md#commits-and-isolation), [Workers](../../../SKILL.md#workers-attempts-and-time-bounds).

Compensate after Execute retries are exhausted. Go folder: `recovery`.

```text
UpdateQuantity.execute -> goTo(ChargePayment)
ChargePayment options: execute retry; execute failure route = VoidPayment
VoidPayment.execute    -> compensate; goTo(RestoreQuantity)       // reads context.recoveryError()
RestoreQuantity.execute -> compensate; forceFail("payment failed")
```

- A Step whose retries ran out may still have taken effect, such as a provider that applied the change and then timed out. So compensation starts with the failed Step's own external call, as `VoidPayment` does for `ChargePayment`: undo it with its original reference, and make every undo a no-op for an action that never happened.

### Fail fast on permanent errors

Derived from: [WaitFor and Execute](../../../SKILL.md#waitfor-and-execute), [Workers and time bounds](../../../SKILL.md#workers-attempts-and-time-bounds).

Route a provider-confirmed permanent error from Execute to a failure-handling Step or ForceFail instead of returning it, which would retry until the budget runs out. For a permanent error in a WaitFor read, see [step.md](../step.md#waitfor-versus-execute).

Go folder: `fail-fast`; in Rust, [control_patterns/fail_fast](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns/fail_fast).

### Manual recovery

Derived from: [WaitFor and Execute](../../../SKILL.md#waitfor-and-execute), [Conditions](../../../SKILL.md#conditions-and-channel-messages), [Locks](../../../SKILL.md#repeated-execution-snapshots-and-locks).

Escalate an exhausted failure to a person. Go folder: `intervention`.

```text
DoWork options: bounded execute retry; execute failure route = AwaitOperator
AwaitOperator.waitFor -> AnyOf(Retry.ForOne(), Skip.ForOne())
AwaitOperator.execute -> if Retry consumed: goTo(DoWork)
                         else: forceFail("skipped by operator")
rpc retry -> Retry.publish();  rpc skip -> Skip.publish()
```

- The decision is durable through the Channel. When operators use the application's own UI, persist the failure in an Attribute that UI reads.
- A losing retry or skip stays queued. When the work can fail again and that leftover must not decide the next failure, or the RPC caller must learn whether its decision counted, the decision RPCs check that the work waits for a decision and claim it in the same commit, under a lock on that work's record ([Close a reply window](control-structures.md#close-a-reply-window-with-an-attribute-lock)). Otherwise the RPCs only publish.

### Graceful timeout

Derived from: [Flow timeout](../../../SKILL.md#flow-timeout-completion-and-cancellation).

Handle the overall Flow deadline with application logic. Go folder: `timeout`.

- A deadline fixed at start is the Flow timeout, not a competing Step; the exceptions are in the [Must](../../../SKILL.md#must). A time travel restarts a Flow timeout still pending at the restored point with its full duration, so a limit that must hold at its original time is also a stored deadline checked at admission or by the receiver.
- Use the handler policy and a timeout handler when the Flow must record a business outcome or clean up; otherwise the fail or cancel policy is enough. See [flow.md](../flow.md#timeout-handler).
- The handler's ForceComplete or ForceFail cancels active Steps, so waiting Steps need no deadline check of their own.
- When closing must start when the Timer fires, or no new Step may start after it, use the fail or cancel policy: under the handler policy, active Steps can start successors until the handler commits a closing decision, even while it waits for a Worker, and a shorter handler retry budget does not bound when closing begins. When late effects must be prevented or reconciled, name the receiver that rejects them or the owner that reconciles them after the close. The timeout can fire late, so a strict external cutoff is also enforced at admission or at the receiver.
- When the handler must also report to another system and holds a lock an RPC takes, it records the outcome and moves to an unlocked Step that reports idempotently and then force-closes. Keep that handler SYNC, so the outcome is stored before the report.
