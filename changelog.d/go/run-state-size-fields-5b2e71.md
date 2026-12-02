---
section: Added
---
- The generated **dexpb.GetFlowSummaryResponse** adds **StateBytes** and **MaxStateBytes**: the run's active state and its state budget in bytes. server-zd 0.1.39 and later report them; they are unset when the Server does not.
