---
section: Fixed
---
- A stepped-down process closes the client connections it accepted while active within about 4 seconds of its answer. Before, an open stream such as a gRPC health **Watch** kept such a connection open. [Step down](pathname:///reference/server/high-availability/#step-down).
