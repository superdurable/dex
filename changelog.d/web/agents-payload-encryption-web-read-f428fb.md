---
section: Fixed
---
- Agent session pages and the agent inbox decrypt encrypted session values in the browser through the codec endpoint, including messages, archived messages, tool calls, approvals, settings, and Flow history tool records. Without a codec endpoint, or when a value does not decrypt, it shows locked with the reason instead of failing the inbox row. Encrypted session settings show read-only. [Ref](/reference/server/payload-encryption#agents).
