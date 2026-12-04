# SubFlow

A SubFlow is a child Flow run that a parent Step starts in WaitFor and waits on as a Condition. The parent's Execute reads the child's result.

A top-level Flow that a Step starts through a Client is not a SubFlow; see [flow.md](flow.md#own-downstream-starts-durably). A child job that needs its own business identity, such as a number people look it up, retry it, or stop it by, is a [top-level child Flow](flow.md#child-jobs-with-their-own-identity).

## SubFlows and child Flows

- A SubFlow ID is derived from the parent Flow ID, the waiting Step execution ID, and the Condition index; the caller cannot choose it. A Step type that starts a SubFlow must not contain `-`. A parent retry never duplicates the child.
- A later run of the same parent Flow ID derives the same SubFlow IDs and, under the default reuse policy, reuses the earlier running or completed children. [Tricky details when you use SubFlows](#identity-and-reuse).
- A child keeps running when its parent Step is canceled or its parent Flow closes; Dex does not stop it.
- A child can close without running its reporting code (StopFlow, exhausted retries, or a Fail/Cancel timeout). A SubFlow's parent still receives the terminal status as the Condition's result; the parent of a top-level child must read it.

## When to use a SubFlow

Usually prefer parallel Steps inside one Flow, or a separate top-level Flow for a separate owner. Use a SubFlow when the child needs its own lifecycle, history, or retries, or when one fan-out is very large; not for code reuse or provider abstraction alone. Define the child's input, output, cancellation, failure handling, duplicate submission, and what happens to it when the parent completes.

## Shape

```text
ParentStep.waitFor(input)
    return AllOf(SubFlow(ChildFlow, childInput1), SubFlow(ChildFlow, childInput2))

ParentStep.execute(context, input)
    result1 = subFlowResult(context, 0)        // output and child Flow ID
    result2 = subFlowResult(context, 1)
    return gracefulComplete(combine(result1, result2))
```

- The child Flow type must be registered on the Worker, and its start Step input must match the input the parent passes.
- Use AllOf to wait for every child. Under AnyOf, the other children keep running after the wait ends; Execute can stop them or pass their Flow IDs on.
- Bound a fan-out that grows with the data ([limits](flow.md#default-limits)). A long-running parent uses Channels, a counter Attribute, and back pressure; see [Parallel SubFlows](patterns/parallel.md#parallel-subflows).

## Identity and reuse

When the generated Request ID does not match, the SubFlow reuse policy decides:

| Existing child | Attach | Restart if previous exits abnormally (default) | Always restart |
| --- | --- | --- | --- |
| None | start | start | start |
| Running | attach | attach | terminate it, then start |
| COMPLETED | return its result | return its result | start |
| FAILED, CANCELED, or TERMINATED | return its result | start | start |

- Always restart, or a time travel of the parent under a SubFlow reset policy that restarts or fails the child, terminates a running SubFlow. The default reset policy attaches and leaves it running.
- Only when a later parent run derives the same child ID and both children must keep running does it need a different parent Flow ID.
- A Step that only waits on Timers or Channels may keep a `-` in its Step type. See [Step types that start SubFlows](https://docs.superdurable.io/reference/server/runtime-data#subflow-step-types).
- SubFlow options are the start options plus a SubFlow reuse policy. See [SubFlowReusePolicy](https://docs.superdurable.io/reference/server/runtime-data#subflow-reuse-policy) and [Later parent runs](https://docs.superdurable.io/reference/server/runtime-data#subflow-parent-lifecycle).

## Failures

- When Dex rejects a child start before the child begins, the parent Step's failure carries the rejection detail. Keep it visible in the recovery route.
- A child failure arrives as its result, not as a parent failure; check it.
- Delivering a child result makes the parent Condition ready; it does not prove the parent consumed it or completed later work.
- A SubFlow without its own Flow timeout can wait forever when no Worker takes its Steps. When the child must end, stop it explicitly or set its Flow timeout.
