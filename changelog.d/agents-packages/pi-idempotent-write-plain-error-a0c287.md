---
section: Fixed
---
- `@superdurable/dex-agents-pi`: a plain error from an `idempotent_write` tool, such as one marked `replay: "safe"`, now propagates. `CallTool` runs the call again with the same tool call ID and records `outcome_unknown` if every attempt throws. It used to record `failed` at once (#2209).
- `@superdurable/dex-agents-pi`: to keep recording `failed` for a definite failure, such as a refused request, an `idempotent_write` tool must now return `isError: true` or throw `ToolExecutionError` instead of a plain error.
- The `ToolCallContext.effect` wrapper example (Python and TypeScript) now turns errors into `ToolExecutionError` only for `read` calls. For a write, convert only an error known to be definite, so a write that may have taken effect keeps its retries or `outcome_unknown`.
