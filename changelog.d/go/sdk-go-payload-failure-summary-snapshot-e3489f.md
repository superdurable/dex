---
section: Fixed
---
- With Worker error-text encryption on, plaintext Worker error detail for payload and value loading failures is fixed SDK text only. It names no key ID, blob ID, Flow ID, FlowService address, Attribute, Channel, or gRPC message. The Worker log and Client errors keep those details.
- A **LoadBlobs** omission is reported as fixed text that Dex still recognizes. A **BlobMessageTooLargeError** keeps its Worker error type. Other value loading failures, such as a failed **LoadBlobs** call, are encrypted.
- The category in plaintext payload failure text comes from what the SDK recorded when it created a **PayloadDecodeError**, so later changes to its **Category** field do not change it.
- With Worker error-text encryption on, a handler error whose **As** method claims to be an SDK diagnostic is still encrypted. A codec error that is a nil **PayloadDecodeError** pointer no longer panics.
