---
section: Fixed
---
- A stepped-down process closes the connections it accepted while active at most about 4.25 seconds after its answer (250 ms grace plus 4 s drain). Still-open streams, such as a gRPC health **Watch**, end with a transport error. [Step down](pathname:///reference/server/high-availability/#step-down).
