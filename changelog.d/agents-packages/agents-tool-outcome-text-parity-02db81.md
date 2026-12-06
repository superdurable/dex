---
section: Fixed
---
- Go shows the truncated error for **outcome_unknown** tool calls marked **tool_step_threw**. TypeScript uses **The tool call failed: unknown error** for empty failure errors and the default rejection text for empty rejection messages, matching Go and Python.
