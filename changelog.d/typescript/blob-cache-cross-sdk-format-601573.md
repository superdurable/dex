---
section: Fixed
---
- A blob cache entry that does not decode as its blob's kind is now a miss. The SDK deletes it, logs a warning with **console.warn**, and loads the value from Dex, instead of failing every attempt or returning a wrong value (#2210).
- The blob cache stores the same entries as the Go, Python, Java, and Rust SDKs, under keys that start with **v2:**. After the upgrade, the SDK loads each value from Dex once; it never reads entries an earlier version wrote. [Reference](/reference/typescript/workers#blob-cache)
