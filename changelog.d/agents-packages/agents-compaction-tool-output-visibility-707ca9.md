---
section: Fixed
---
- Context summary prompts no longer copy tool outputs that hooks, processors, middleware, or filters may have changed before the model saw them. They show **CONTEXT_SUMMARY_OMITTED_TOOL_OUTPUT** (**contextSummaryOmittedToolOutput**) instead (#1913).
- New **describe_stored_message_without_tool_output** (**describeStoredMessageWithoutToolOutput**) describes a stored message that way, also for a stored tool call note's outcomes; pass it to **build_context_summary_prompt** (**buildContextSummaryPrompt**). The default formatter is unchanged.
- Every adapter's summary, and the built-in loop's summary request, omit tool outputs and stored note outcomes. Summaries written before the upgrade are kept.
