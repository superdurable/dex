---
section: Changed
---
- Dex Web offers the session Actions `resolve_interrupt`, `answer_question`, `steer_user_message`, and `cancel_turn` only while they can act. See [What Dex Web shows](https://docs.superdurable.io/reference/agents/dex-web#what-dex-web-shows).
- New bool Attributes back these Action conditions: `HasPendingInterrupt`, `HasPendingQuestion`, and `HasControllableTurn`. Every core writes them, in plaintext, with `PendingInterrupts` and `AgentState`.
- A session shows none of the four Actions until a 0.6.20 or later Worker writes these Attributes, such as at its next turn.
