# Design patterns

A pattern combines several [facts](../../SKILL.md#facts) for a common business shape, named in its `Derived from:` line. Patterns are suggestions: when the business differs, derive a variant from the same facts. The [Must rules](../../SKILL.md#must) hold in every variant.

Choose the smallest Flow shape that meets the requirement, and prefer the nearest pattern to an ad hoc coordination loop. Keep its Flow shape, replace the domain and integrations, then read the selected language's pattern guidance and copy API usage from the runnable example.

Skeletons in the pattern files are language-neutral pseudocode. `A.waitFor` and `A.execute` are the two methods of Step `A`. Open only the file of the pattern you need.

## Runnable examples

Most patterns have a runnable example in each SDK; a section says when its example is partial, simplified, or missing:

| Language | Pattern root | Folder naming |
| --- | --- | --- |
| Go | [examples/go/patterns](https://github.com/superdurable/dex/tree/main/examples/go/patterns) | kebab-case |
| Python | [examples/python/dex_examples/patterns](https://github.com/superdurable/dex/tree/main/examples/python/dex_examples/patterns) | kebab-case |
| TypeScript | [examples/typescript/src/patterns](https://github.com/superdurable/dex/tree/main/examples/typescript/src/patterns) | kebab-case |
| Java | [examples/java/src/main/java/io/superdurable/dex/patterns](https://github.com/superdurable/dex/tree/main/examples/java/src/main/java/io/superdurable/dex/patterns) | lowercase, no separators |
| Rust | [examples/rust/src/patterns](https://github.com/superdurable/dex/tree/main/examples/rust/src/patterns) | snake_case |

Each section names its Go folder. The other languages use the same folder name in their own style. A few patterns live under `primitives/` or `products/`; the section says so. In Rust, Decision with Deadline (Deferred choice), Critical section, and Cancel with child Flows live under [examples/rust/src/control_patterns](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns).

## Choose a pattern

The [Patterns](../../SKILL.md#patterns) table in SKILL.md lists the most common patterns; they are not repeated here.

| Requirement | Pattern |
| --- | --- |
| Define and version workflows as data at runtime using a shared set of actions and external conditions | [Workflow DSL](patterns/flow-shapes-and-state.md#workflow-dsl) |
| Start one business operation from an API | [Root Flow admission](patterns/flow-shapes-and-state.md#root-flow-admission) |
| Run known, distinct branches in parallel | [Static parallel Steps](patterns/parallel.md#static-parallel-steps) |
| Run one Step per input item | [Dynamic parallel Steps](patterns/parallel.md#dynamic-parallel-steps) |
| Proceed only after every branch finishes | [Await parallel Steps](patterns/parallel.md#await-parallel-steps) |
| Proceed after the first branch or n of m branches, optionally in rounds | [Partial join and reset](patterns/parallel.md#partial-join-and-reset) |
| Keep the first result, cancel the rest | [First-win parallel Steps](patterns/parallel.md#first-win-parallel-steps) |
| Child Flow runs that need their own lifecycle, history, or retries, or a very large fan-out | [Parallel SubFlows](patterns/parallel.md#parallel-subflows) |
| Recover when WaitFor fails | [WaitFor failure recovery](patterns/failure-handling.md#waitfor-failure-recovery) |
| Stop retrying a provider error confirmed permanent | [Fail fast on permanent errors](patterns/failure-handling.md#fail-fast-on-permanent-errors) |
| Finish only after internal producers' messages are handled | [Drain internal Channels](patterns/channels-and-updates.md#drain-internal-channels) |
| Stop child Flows when the case is canceled | [Cancel with child Flows](patterns/control-structures.md#cancel-with-child-flows) |
| Map a control structure to its Dex recipe | [Control structures](patterns/control-structures.md#control-structures) |
| Return to the caller at a durable milestone | [Responsive update](patterns/channels-and-updates.md#responsive-update) |
| One long-lived Flow per business entity, optionally queried with SQL | [Entity Flow with Attribute Sync](patterns/flow-shapes-and-state.md#entity-flow-with-attribute-sync) |
| Durable AI agent | [Durable AI agents](patterns/ai-agents.md#durable-ai-agents) |

## Self-check

- Does the graph expose every success, wait, retry exhaustion, cancellation, timeout, and terminal path?
- Is every runtime-sized fan-out bounded?
- Are losing or abandoned branches safe?
- Is progress classified as durable or best effort?
- Is every loop and external wait bounded, or given an explicit stop path?
- Does each pattern you used still fit the business, checked against the facts its `Derived from:` line names?
