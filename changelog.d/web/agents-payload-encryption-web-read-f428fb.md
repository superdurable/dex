---
section: Fixed
---
- Agent session pages and the agent inbox decrypt encrypted session values in the browser through the codec endpoint, including messages, tool calls, approvals, settings, and Flow history Step values. Without a codec endpoint, or when a value does not decrypt, it shows locked with the reason instead of failing the inbox row. [Ref](/reference/server/payload-encryption#agents).
