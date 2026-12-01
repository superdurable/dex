---
bump: patch
---
- AI agents, Tools: a tool-call ID removes duplicates only among retries of one call. Key a write that must happen once per business action by that action, because a later model call, such as one after a mid-turn deploy changes the prompt, asks under a new call ID.
