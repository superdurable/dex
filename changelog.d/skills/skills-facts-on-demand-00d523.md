---
bump: patch
---
- `dex-app-builder/SKILL.md` is now about 15 KB, down from 39 KB. The facts of each primitive moved unchanged into that primitive's reference, the pattern table and the design suggestions moved into `core/patterns.md`, and SKILL.md keeps the rules that hold for every Flow.
- Removed the skill-level version check and `references/core/plugin-version-check.md`. The Claude Code and Cursor plugin hook still reports an outdated plugin at session start.
- SKILL.md now routes a change to an application that has open Flows to "Versioning Flow code".
- Added a rule: decide what already happened from Attributes, never from Flow history.
