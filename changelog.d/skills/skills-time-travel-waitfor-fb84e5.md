---
bump: patch
---
- "Steps that already wait" now describes time travel to the waiting Step execution's `WaitFor` as the way to apply new `WaitFor` code to open runs: search gives only candidates, so each run's exact Step execution is checked before and after the time travel; time travel rolls back the whole run; and the operator chooses explicitly whether later input applies again.
- Timers: a `WaitFor` that can run again, after time travel or as a new Step execution after a deploy, and whose deadline is measured from a business start time, keeps that deadline in its Step input or an Attribute committed by the time the Step execution was created, and uses the stored deadline minus the current clock as the Timer duration. Clock skew between the Worker and the Server can move the wake-up either way. It does not use the Context's first-attempt time, which time travel keeps.
- Time travel: a `WaitFor` that runs again schedules the Timers of its new result; only Timers present at the point keep their original fire times.
