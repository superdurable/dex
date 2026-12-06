---
section: Fixed
---
- Context summary prompts no longer copy tool outputs that hooks, processors, middleware, or filters may have changed before the model saw them. They show **CONTEXT_SUMMARY_OMITTED_TOOL_OUTPUT** (**contextSummaryOmittedToolOutput**) instead (#1913).
- New **describe_stored_message_without_tool_output** (**describeStoredMessageWithoutToolOutput**) describes a stored message that way; pass it to **build_context_summary_prompt** (**buildContextSummaryPrompt**).
- Mastra, Vercel AI SDK, Pydantic AI, LangGraph, and Google ADK summaries always omit tool outputs. OpenAI Agents omits them when a **callModelInputFilter** or handoff input filter is set (Python names alike). Summaries written before the upgrade are kept.
