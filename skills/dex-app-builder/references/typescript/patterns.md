# TypeScript design patterns

Pick a pattern in [core patterns](../core/patterns.md). This page maps each
pattern to its TypeScript example under
[examples/typescript/src](https://github.com/superdurable/dex/tree/main/examples/typescript/src).
`JobService`, `JobStatus`, and `JobState` are application types.

| Pattern | TypeScript shape | Example under `examples/typescript/src/` |
| --- | --- | --- |
| Static parallel Steps | `goToMany(StepMovement.of(A, x), StepMovement.of(B, x))` | `patterns/parallel/parallel-step-flows.ts` |
| Dynamic parallel Steps | `goToMany(...items.map((item) => StepMovement.of(Work, item)))` | same file |
| Await all parallel Steps | `join.fork(...)` starts the branches and the waiter; each branch returns `join.endBranch(...)`; the waiter uses `join.forAllBranches(round)` | same file; [skeleton](#await-all-parallel-steps) |
| First win | `withCancelingSiblingSteps(gracefulComplete(x), Work)` | same file |
| Parallel SubFlows: basic, wait for half, long-lived and short-lived parent, partitioning, back pressure | `Wait.allOf(...SubFlow.run(...))`, quorum Channel, bounded request Channel | `patterns/parallel-subflows/parallel-subflows.ts` |
| Polling with WaitFor Timer | `waitFor` returns `Wait.until(Timer.byDuration(...))`; `execute` checks once and returns `goTo` to the same Step with the next round | `patterns/polling-with-timer/polling-with-timer-flow.ts` |
| Polling with long-running Step heartbeat | one async `execute` loop with heartbeats | `patterns/polling/polling-flow.ts`; [skeleton](#polling) |
| Cron | Timer raced with trigger and skip Channels | `patterns/cron/cron-schedule-flow.ts` |
| Reminder | Timer raced with an opt-out Channel | `patterns/reminders/reminder-flow.ts` |
| Idle Timer (Inactivity tracker) | activity Channel restarts the Timer wait | `patterns/inactiveness-tracker-timer/inactiveness-tracker-flow.ts` |
| Idle Timer with Resolution (Inbound event loop) | one Step waits on `Wait.anyOf(replies.atLeast(1), resolutions.forOne(), Timer.byDuration(...))` and loops back; closing Steps return `forceCompleteIfChannelsEmpty` on `replies` | `patterns/inbound-event-loop/support-ticket-flow.ts` |
| Execute failure recovery | `executeFailure: ExecuteFailure.proceedTo(Compensate)` | `patterns/recovery/failure-recovery-flow.ts` |
| Fail fast on permanent errors | `execute` routes a confirmed permanent provider error instead of throwing into retry | [`patterns/fail-fast/expense-reimbursement-flow.ts`](https://github.com/superdurable/dex/blob/main/examples/typescript/src/patterns/fail-fast/expense-reimbursement-flow.ts) |
| WaitFor failure recovery | `waitForFailure: "proceed"`, then `context.waitForMethodFailed()` in `execute` | `primitives/proceed-on-wait-failure/proceed-on-wait-failure-flow.ts` |
| Manual recovery | failed Step proceeds to a Step waiting on operator Channels fed by verb-named RPCs | `patterns/intervention/manual-recovery-flow.ts` |
| Graceful timeout | `StartFlowOptions.timeoutMs` plus `Flow.handleTimeout` returning a decision | `patterns/timeout/flow-graceful-timeout.ts` |
| Drain internal Channels | side Step loops until a final marker | `patterns/drain-channels/internal/drain-internal-channels-flow.ts` |
| Drain for external publishing | `forceCompleteIfChannelsEmpty(output, fallback, channel)`; the controller starts with `IdReusePolicy.ALLOW_IF_NOT_RUNNING`, a per-message `requestId`, and `ignoreAlreadyStarted: true`, and on `FlowAlreadyStartedError` publishes with `invokeRPCWithOptions` and a per-message `requestId` | `patterns/drain-channels/external-publishing/draining-channel-flow.ts` |
| Control Long-Running Work | RPCs write batch size and stop Attributes; each batch reads them first | `patterns/control-long-running-work/record-backfill-flow.ts` |
| Responsive update: Step completion | `client.waitForStepCompletion(flowId, StepExecutionId.of("Step"), options)` | `patterns/wait-for-step-completion` |
| Responsive update: Attribute match | `client.waitForAttributeMatch(flowId, revision, AttributeMatch.greaterThan(seen), options)` | `products/job-post/job-post-flow.ts` |
| Responsive update: Stream | `client.readStream` with a persisted resume token | `primitives/stream/stream-flow.ts` |
| Entity Flow with Attribute Sync (Entity store) | one Flow per entity, RPC mutations with locks, `syncToAttributeStore()` | `patterns/entity-store/user-profile-flow.ts` |
| Entity Flow | one long-lived Flow per entity, locked RPCs, Client reads | [`patterns/entity-flow/customer-account-flow.ts`](https://github.com/superdurable/dex/blob/main/examples/typescript/src/patterns/entity-flow/customer-account-flow.ts) |
| Child Flows with business identity | a Step starts top-level child Flows with stable Flow IDs; children report back durably | [`patterns/child-flows-business-identity/order-fulfillment-flow.ts`](https://github.com/superdurable/dex/blob/main/examples/typescript/src/patterns/child-flows-business-identity/order-fulfillment-flow.ts) |
| Sequentially chunked AttributeMap | bounded `current` instance plus immutable archived chunks | `patterns/sequentially-chunked-attribute-map/chunked-subscriber-flow.ts` |
| Hash-partitioned AttributeMap | stable hash of a canonical key selects a bucket instance | `patterns/hash-partitioned-attribute-map/customer-directory-flow.ts`, `patterns/hash-partitioned-attribute-map/controller.ts` |

## Polling

```typescript
import { setTimeout as sleep } from "node:timers/promises";

const POLL_INTERVAL_MS = 2_000;
const JOB_CALL_TIMEOUT_MS = 10_000;
const MAX_JOB_WAIT_MS = 10 * 60_000;

const jobProgress = new Stream("JobProgress", jsonCodec<JobStatus>(), 1 << 20);

class AwaitJob implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly jobs: JobService) {}

  public getStepType(): string {
    return "AwaitJob";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: MAX_JOB_WAIT_MS,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: MAX_JOB_WAIT_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordJobWaitFailure),
    };
  }

  public async execute(context: AsyncContext, jobId: string): Promise<StepDecision> {
    let reportedState = context.getLastHeartbeatValue<JobState>();
    while (true) {
      const status = await this.jobs.getJobStatus(jobId, AbortSignal.timeout(JOB_CALL_TIMEOUT_MS));
      if (status.state === "SUCCEEDED") {
        return gracefulComplete(status.result);
      }
      if (status.state === "FAILED") {
        return forceFail(`job ${jobId} failed`);
      }
      if (status.state !== reportedState) {
        jobProgress.write(context, status);
        reportedState = status.state;
      } else {
        await context.recordHeartbeat(reportedState);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

class RecordJobWaitFailure implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RecordJobWaitFailure";
  }

  public execute(context: Context, jobId: string): StepDecision {
    return forceFail(`waiting for job ${jobId} failed: ${context.recoveryError?.detail ?? "unknown"}`);
  }
}
```

Use `AbortSignal.timeout(ms)` for each provider call and `setTimeout` from
`node:timers/promises` between rounds. The heartbeat default is in the
[StepOptions reference](https://docs.superdurable.io/reference/typescript/step-options#defaults).

## Await all parallel Steps

```typescript
const workCompleted = new Join("parallel-complete", doubleCodec);

interface WorkItem {
  readonly index: number;
  readonly round: JoinRound;
}

class AwaitDoWork implements Step<WorkItem> {
  public getStepType(): string {
    return "DoWork";
  }
  public execute(context: Context, item: WorkItem): StepDecision {
    return workCompleted.endBranch(context, item.round, item.index);
  }
}

class Await implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;
  public getStepType(): string {
    return "Await";
  }
  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(workCompleted.forAllBranches(round));
  }
  public execute(context: Context, round: JoinRound): StepDecision {
    return gracefulComplete(workCompleted.branchResults(context, round).length);
  }
}

class AwaitInit implements Step<number> {
  public readonly inputCodec = doubleCodec;
  public getStepType(): string {
    return "SplitItems";
  }
  public execute(context: Context, count: number): StepDecision {
    return goToMany(
      ...workCompleted.fork(
        context,
        Array.from({ length: count }, (_, index) => (round: JoinRound) =>
          StepMovement.of(AwaitDoWork, { index, round }),
        ),
        (round) => StepMovement.of(Await, round),
      ),
    );
  }
}
```

- Register the Join in `getPersistenceSchema().channels` and all three Steps
  in `getSteps()`. A Step whose input is a bare `JoinRound` uses
  `inputCodec = joinRoundCodec`.
- A partial join waits `forBranches(round, n)` or `forFirstBranch(round)`; the
  next round's split Step resets with `forRemainingBranches`
  (`patterns/workflow-patterns/partial-joins.ts`).

## TypeScript notes for other patterns

- Partitioned AttributeMaps: an upsert passes the same bucket to both
  `lockAttributeMapInstances` and `loadAttributeMapInstances` in
  `client.invokeRPCWithOptions`; a read passes only the load.
- Graceful timeout: `handleTimeout(context)` may take `AsyncContext`. Load
  state through `StartFlowOptions.timeoutHandlerOptions`. Route exhausted
  handler retries with `FlowTimeoutHandlerFailure.proceedTo(step)`; that Step
  uses `inputCodec = voidCodec`.
