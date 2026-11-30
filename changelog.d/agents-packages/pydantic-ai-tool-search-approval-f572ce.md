---
section: Fixed
---
- `dex-agents-pydantic-ai`: with `pydantic-ai-slim` 2.71 or later, a `search_tools` call no longer waits for approval. Pydantic AI listed it as an approval, so a session paused before a read-only tool search (#2351).
- The Pydantic AI packages are tested with `pydantic-ai-slim` 2.77.0. The range stays `>=2.64,<3`.
