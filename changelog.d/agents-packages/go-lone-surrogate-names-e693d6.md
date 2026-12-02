---
section: Fixed
---
- Go core: `send_user_message`, `steer_user_message`, and `resolve_interrupt`
  refuse a `sender_name` or `resolver_name` with a lone surrogate escape such
  as `\ud800`, as the Python and TypeScript cores do. Before, Go read it as
  U+FFFD and accepted it.
