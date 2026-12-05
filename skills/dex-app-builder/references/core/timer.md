# Timer

A Timer is a durable Server-side WaitFor Condition. It survives Worker and Server restarts and uses no Worker while it waits.

## Timers

- A Timer waits a whole-second duration from the Server time of the WaitFor result that commits it. It is elapsed time, not a calendar: the application computes calendar dates, and a deadline business logic compares with the clock is stored in an Attribute.
- A WaitFor that runs again starts a new Timer, so a hard-coded full duration restarts the clock. For a deadline measured from a business start, keep the deadline in Step input or an Attribute committed before the Step execution was created (start input reaches only the start Step), and wait max(0, ceil(deadline - now)). Do not measure this deadline from the Context's first-attempt time: time travel keeps it. Clock skew can move the wake-up either way.
- A Timer never fires early unless SkipTimer skips it, but it can fire late, with no fixed bound, when the Server is busy or fails over.

## When to use

| Need | Use |
| --- | --- |
| A durable delay, reminder, or business deadline | Timer Condition |
| A deadline that races a user action | AnyOf(Timer, Channel) in one waiting Step, so Execute sees which fired; not a Timer-only Step that an RPC cancels |
| A recurring schedule | The cron pattern: AnyOf(Timer, trigger Channel, skip Channel) in a loop |
| A deadline for the whole Flow, fixed at start | The Flow timeout, unless closing may wait for a Worker ([Must](../../SKILL.md#must), [flow.md](flow.md#flow-timeout)) |
| Waiting for an external system to become ready | A [Polling](patterns/polling-and-timers.md#polling) shape, which calls the provider in Execute |
| Delay before the first work | A start Step that waits on a Timer |

## Rules

- Timers in Until, AnyOf, and AllOf need no names. Give a Timer an ID when an operation selects it by ID, and always inside AnyCombinationOf.
- After each accepted activity in an inactivity window, return to a Step that creates a new Timer.

## Skip a Timer

SkipTimer makes a pending Timer behave as fired. It selects the Step execution and either the Timer's Condition ID or its zero-based Condition index. It works only on an active Flow. Use it in tests, and in production to end a waiting Timer early.

- A deploy never changes a Timer that already waits. To shorten a deadline, new Steps use the new duration, and a periodic job or operator action calls SkipTimer on each old Timer once its new deadline passes. See [application.md](application.md#steps-that-already-wait).
- Acceptance is not proof of execution. The Timer may fire on its own before the skip applies.
- The Execute that follows runs asynchronously. Confirm it with a Step-completion wait or a business read.
- SkipTimer can also fire the Flow timeout early, which starts the timeout policy at once; it takes a dedicated selector, given in [Skip a Timer](https://docs.superdurable.io/reference/server/runtime-client#skip-a-timer).
