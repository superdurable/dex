---
section: Added
---
- **dexcli agents-tui** shows the session's approval mode in the footer when the session offers modes, such as **Accept edits**. **Shift-Tab** switches to the next mode; a refused switch keeps the old one and says so.
- **/approvals** lists the modes and the session's rules; **/approvals MODE** switches the mode, and **/approvals remove ID** removes a rule.
- The approval panel adds **a**: approve and stop asking for this exact command, or this tool, for the rest of the session. A call a mode or rule approved shows **auto-approved (Accept edits)** or **auto-approved (rule: git status)**.
