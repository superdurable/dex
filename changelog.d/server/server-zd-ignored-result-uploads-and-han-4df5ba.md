---
section: Fixed
---
- Hard-delete Attribute values in a Step result that the server ignores as stale, or replaces with a failure such as for an exceeded run state limit, are deleted from object storage right away. Before, they stayed until the run was purged.
- A Step attempt that a Worker returned unrun is handed out again after a short backoff when the server task handing it out fails unexpectedly. Before, it waited for the next partition rebuild, such as a restart.
