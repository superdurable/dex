---
section: Fixed
---
- Set-aside store cleanup no longer deletes into a file system mounted inside a set-aside copy. It removes symbolic links without following them, keeps the mounted files, and logs a warning. See [Local store volume](/reference/server/kubernetes#local-store-volume).
