---
section: Fixed
---
- A WaitFor result that starts a SubFlow with invalid parameters it supplies, such as an empty **WorkerTarget** override, now fails the Flow as **FLOW_ERROR_TYPE_INVALID_USER_FLOW_CODE** instead of **FLOW_ERROR_TYPE_INTERNAL**. A Step type containing a dash that starts SubFlows fails the same way.
- Inherited FlowConfig values that the server's current limits reject still fail as **FLOW_ERROR_TYPE_INTERNAL**. Step failure history and recovery information report the same error type as the Flow.
- Upgrade the active process and every standby together; an older server reports these failures as **FLOW_ERROR_TYPE_INTERNAL**, also on replay after a rollback. [Reference](/reference/server/upgrades).
