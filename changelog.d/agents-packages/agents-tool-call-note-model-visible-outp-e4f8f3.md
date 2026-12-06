---
section: Fixed
---
- Tool call notes of failed, steered, or stopped turns no longer copy a succeeded call's output, which hooks, middleware, or graph nodes may have kept from the model. They show **OMITTED_OUTPUT_TOOL_RESULT** (**omittedOutputToolResult**, **OmittedOutputToolResult**) in every runner (#1913).
- Failed, rejected, and unknown outcomes keep their text, now the same in Go, Python, and TypeScript: an empty error or rejection message counts as missing, and a thrown unknown outcome shows its error.
- Messages a steered, stopped, or failed turn keeps, and turns rebuilt from them, give every succeeded call **OMITTED_OUTPUT_TOOL_RESULT** without images, including results already answered in the LangGraph checkpoint, Mastra or ADK run state, or OpenAI Agents run items.
- Claude Agent SDK notes show **OMITTED_OUTPUT_TOOL_RESULT** for an approved Claude Code tool too.
- Vercel AI SDK continuations give a succeeded call of a renamed or removed tool **OMITTED_OUTPUT_TOOL_RESULT**, since its **toModelOutput** no longer applies.
- The Python OpenAI Agents runner fails a call whose output does not match the tool's **output_type** with a fixed message, without the output or validation details that could quote it.
