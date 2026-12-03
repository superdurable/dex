---
section: Changed
---
- The session graph gives `resolve_interrupt`, `answer_question`,
  `steer_user_message`, and `cancel_turn` Action conditions, so Dex Web offers
  each one only while it can act. They read three new bool Attributes that
  the Python, TypeScript, and Go cores write with the state they describe:
  `HasPendingInterrupt` and `HasPendingQuestion` with `PendingInterrupts`, and
  `HasControllableTurn` with `AgentState`. See
  [What Dex Web shows](https://docs.superdurable.io/reference/agents/dex-web#what-dex-web-shows).
- Dex Web offers none of the four Actions on a session until a 0.6.20 or later
  Worker writes the Attributes, such as at its next turn. Upgrade every Worker
  of the Flow type; an earlier Worker leaves them as they were.
