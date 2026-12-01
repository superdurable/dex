---
section: Added
---
- `GetFlowSummary` reports a run's active state size and its state budget in the new optional fields `state_bytes` and `max_state_bytes`. They are the two numbers that [**limits.maxFlowStateBytes**](/reference/server/configuration#flow-state-budget) compares. Runs without recorded storage usage leave `state_bytes` unset.
