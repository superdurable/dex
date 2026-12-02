---
section: Added
---
- `dex-agents`, `@superdurable/dex-agents`, and the Go core: the optional
  `resolver_name` (`resolverName`, `ResolverName`) on `ResolveInterruptRequest`
  and `AnswerQuestionRequest` holds a self-declared display name of the person
  who approves, rejects, answers, or declines. The session stores it on
  `AgentToolCall.resolver_name` and in the `interrupt_resolved` event, so UIs
  can show who decided. The RPCs return false for a name that
  `is_valid_sender_name` refuses. Encoding omits an absent name, and a Worker
  before this release ignores it. The Go core serves only `resolve_interrupt`.
- `AgentSessionClient.resolve_interrupt` and `answer_question` (Python) and
  `AgentSessionTestClient.resolveInterrupt` and `answerQuestion` (TypeScript)
  take an optional resolver name. The session graph declares the optional
  `resolver_name` input of the `resolve_interrupt` and `answer_question`
  Actions.
