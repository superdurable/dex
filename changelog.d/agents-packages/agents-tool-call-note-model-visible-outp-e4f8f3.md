---
section: Fixed
---
- The note a failed, steered, or stopped turn stores no longer copies a succeeded call's raw output, which could hold fields the application keeps from the model, such as one a Vercel AI SDK tool's `toModelOutput` drops. It shows the result the runner gave the model, or else the new `OMITTED_OUTPUT_TOOL_RESULT` (`omittedOutputToolResult`, `OmittedOutputToolResult`). Failed, rejected, and unknown outcomes are unchanged (#1913).
- Runners tell the core which result to show with the new optional `describe_model_visible_tool_output` (`describeModelVisibleToolOutput`, Go `ModelVisibleToolOutputDescriber`). The built-in loops and the OpenAI Agents, Pydantic AI, LangGraph, Claude Agent SDK, Mastra, and Eino runners show the recorded output, except for an OpenAI Agents tool with output guardrails. The Vercel AI runner omits results of tools with `toModelOutput`, and the Google ADK runner omits every succeeded output.
- `build_turn_failure_note` and `build_tool_call_note` (and the TypeScript builders) take that method as an optional argument; without it they omit every succeeded output. Go adds `BuildTurnFailureNoteWithDescriber` and `BuildToolCallNoteWithDescriber`.
