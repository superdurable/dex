---
section: Fixed
---
- A WaitFor result that starts a SubFlow with invalid parameters, such as an empty **WorkerTarget**, now fails the Flow as **FLOW_ERROR_TYPE_INVALID_USER_FLOW_CODE** instead of **FLOW_ERROR_TYPE_INTERNAL**. A Step type containing a dash that starts SubFlows fails the same way.
