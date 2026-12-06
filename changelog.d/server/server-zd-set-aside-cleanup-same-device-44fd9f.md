---
section: Fixed
---
- Set-aside store cleanup keeps every subtree on a different device than the store's parent directory, such as a file system mounted inside a set-aside copy, and logs a warning. It removes symbolic links without following them.
- Set-aside store cleanup does not detect a bind mount of the same file system. Unmount it before cleanup runs or before you delete a copy by hand. See [Local store volume](/reference/server/kubernetes#local-store-volume).
