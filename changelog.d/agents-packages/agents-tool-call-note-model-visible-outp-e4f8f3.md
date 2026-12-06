---
section: Fixed
---
- Tool call notes of failed, steered, or stopped turns no longer copy a succeeded call's output, which hooks, middleware, or graph nodes may have kept from the model. They show **OMITTED_OUTPUT_TOOL_RESULT** (**omittedOutputToolResult**, **OmittedOutputToolResult**) in every runner (#1913).
- Failed, rejected, and unknown outcomes keep their text, now the same in Go, Python, and TypeScript: an empty error or rejection message counts as missing, and a thrown unknown outcome shows its error.
- A result that Dex writes for a succeeded call the framework has not stored yet, when a turn is steered, stopped, or failed, or when it is rebuilt, is **OMITTED_OUTPUT_TOOL_RESULT** without images. Eino turns that fail on a configuration check store it too.
- Claude Agent SDK notes show **OMITTED_OUTPUT_TOOL_RESULT** for an approved Claude Code tool too.
- Vercel AI SDK continuations give a succeeded call of a renamed or removed tool **toolCallOutputOmittedResult**, since its **toModelOutput** no longer applies.
- Pydantic AI keeps such a result only for its own **search_tools** and **load_capability** tools, without images; an application tool with its own **tool_kind** gets the placeholder.
- The Python OpenAI Agents runner fails a call whose output does not match the tool's **output_type** with a fixed message, without the output or validation details that could quote it.
