---
section: Fixed
---
- **dex-agents-claude-agent-sdk** and **@superdurable/dex-agents-claude-agent-sdk**: a call without approval whose custom tool a deploy renamed or removed now records **failed** on its first tool Step attempt and **outcome_unknown** on a retry. Before, it recorded **succeeded** (#2201).
- A call that needed approval still records **succeeded**, because its tool Step cannot tell it from a Claude Code tool. The model reads **outcome_unknown** for it (#2349). [Ref](typescript/claude-agent-sdk/README.md#tool-sources-and-connector-tools)
