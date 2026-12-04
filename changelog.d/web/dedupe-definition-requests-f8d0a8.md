---
section: Fixed
---
- Parts of a page that read the Flow type list, the v2 catalog, or the Dex Server readiness at the same time now
  share one request instead of sending several. A route change no longer restarts the 30-second readiness check.
