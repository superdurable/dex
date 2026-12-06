---
section: Fixed
---
- Tool call notes of failed, steered, or stopped turns no longer copy a succeeded call's raw output. They show the result the runner says the model saw, or else **OMITTED_OUTPUT_TOOL_RESULT** (**omittedOutputToolResult**, **OmittedOutputToolResult**). Other outcomes are unchanged (#1913).
- Runners report that result with the new optional **describe_model_visible_tool_output** (**describeModelVisibleToolOutput**, Go **ModelVisibleToolOutputDescriber**).
- **build_turn_failure_note**, **build_tool_call_note**, and the TypeScript builders take that method as an optional argument and omit every succeeded output without it. Go adds **BuildTurnFailureNoteWithDescriber** and **BuildToolCallNoteWithDescriber**.
- Built-in loops show the recorded output. OpenAI Agents and Vercel AI omit it for a tool with output guardrails or **toModelOutput** and for a tool the Worker no longer has; OpenAI Agents also omits every output when **callModelInputFilter** (**call_model_input_filter**) is set.
- The Claude Agent SDK, Mastra, Pydantic AI, LangGraph, and Google ADK runners omit every succeeded output, since hooks, processors, or graph nodes may change it. Eino omits it with **Handlers**, **Middlewares**, a **GenModelInput**, or an **AgentConfigBuilder**.
- Items a steered, stopped, or failed turn keeps, and turns rebuilt after a tool rename, give a succeeded call **OMITTED_OUTPUT_TOOL_RESULT** without images when its tool is gone or an output guardrail, **toModelOutput**, or a **PostToolUse** hook may change its output.
- The Python OpenAI Agents runner fails a call whose output does not match the tool's **output_type** with a fixed message, without the output or validation details that could quote it.
