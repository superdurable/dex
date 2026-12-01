---
bump: patch
---
- "Steps that already wait" now describes time travel to the waiting Step execution's `WaitFor` as the way to apply new `WaitFor` code to open runs: who may run it, how to find the runs and the exact Step execution, and when it is cheap and safe.
- Timers: a `WaitFor` that can run again, after time travel or as a new Step execution after a deploy, and whose deadline is measured from a business start time, stores that deadline and uses the stored deadline minus the current clock as the Timer duration instead of a hard-coded full duration. It does not use the Context's first-attempt time, which time travel keeps.
