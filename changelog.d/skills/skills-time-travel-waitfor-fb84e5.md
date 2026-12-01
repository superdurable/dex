---
bump: patch
---
- "Steps that already wait" adds time travel to a waiting Step execution's `WaitFor` to apply new `WaitFor` code: check the exact Step execution before and after, accept that the whole run rolls back, and choose write reapply explicitly.
- Timers: a `WaitFor` that can run again computes a business deadline Timer from a stored deadline minus the current clock, not a fixed duration and not the Context's first-attempt time, which time travel keeps.
- Time travel: a `WaitFor` that runs again schedules the Timers of its new result; only Timers present at the point keep their original fire times.
