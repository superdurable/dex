---
section: Fixed
---
- A hard-delete Attribute upload that fails part way deletes only the objects it wrote. An object that already existed at a key it tried to create stays. An object whose write had an unknown outcome also stays; the next start deletes it when no committed state refers to it.
- The object storage startup self-check no longer deletes a probe object of another process when its own probe key is already taken.
