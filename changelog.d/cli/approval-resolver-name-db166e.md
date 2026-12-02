---
section: Added
---
- **dexcli agents-tui** names who resolved an approval or a question in another client, such as Dex Web with **Your name**, as **Approved by Alice in another client.** It reads the name from the session's **interrupt_resolved** event, which agents 0.6.20 and later write, and shows no name without that event. It sends no resolver name itself.
