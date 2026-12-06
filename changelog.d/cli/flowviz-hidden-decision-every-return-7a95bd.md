---
section: Fixed
---
- `dexcli visualize` reports a blocking **hidden_dex_decision** for every Go, Python, and Rust Execute or timeout handler return that is not a recognized Dex decision, such as a helper call in one branch, a returned variable, or an arm of a Python conditional expression or a Rust `if` or `match` expression, as TypeScript does. Before, Go, Python, and Rust reported it only when no return was recognized, and the graph left out the other hidden decisions.
