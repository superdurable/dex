---
section: Fixed
---
- `dexcli visualize` reports a blocking **hidden_dex_decision** for every Go and Python Execute or timeout handler return that is not a recognized Dex decision, such as a helper call in one branch, a returned variable, or a Python conditional expression arm, as TypeScript does. Before, Go and Python reported it only when no return was recognized, and the graph left out the other hidden decisions.
