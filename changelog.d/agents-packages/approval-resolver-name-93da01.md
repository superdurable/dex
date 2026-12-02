---
section: Added
---
- All cores: optional `resolver_name` on `ResolveInterruptRequest` and
  `AnswerQuestionRequest`, a self-declared name of who decided, stored on
  `AgentToolCall` and in the `interrupt_resolved` event. See
  [Resolver names](https://docs.superdurable.io/reference/agents/approvals#resolver-names).
- The RPCs return false for a name that `is_valid_sender_name` refuses.
  Encoding omits an absent name; an older Worker ignores it.
- Python `AgentSessionClient` and TypeScript `AgentSessionTestClient` take an
  optional resolver name; the session graph declares the new Action input.
