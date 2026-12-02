---
section: Added
---
- A tool approval or a question can carry a self-declared resolver name, **resolver_name**, on **resolve_interrupt** and **answer_question**. The session stores it on the tool call record and the **interrupt_resolved** event, and Dex Web and dexcli agents-tui show who approved or rejected. The name is not authenticated. [Reference](/reference/agents/approvals#resolver-names).
