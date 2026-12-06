---
section: Fixed
---
- Plaintext payload failure text in Worker errors uses only the category and key ID that the SDK recorded when it created a **PayloadDecodeError**. Later changes to its **Category** or **KeyID** fields no longer change that text.
- A Worker no longer sends the text of a failed **LoadBlobs** call in plaintext. The failure names the gRPC status code, and the Worker logs the full error. For **BlobMessageTooLargeError**, the detail omits the text of **Err**.
- A Worker sends handler error text in plaintext only for failures that the SDK itself wrote. A handler error whose **As** method claims otherwise is still encrypted.
- A codec error that is a nil **PayloadDecodeError** pointer no longer panics. An invalid envelope returned by **PayloadCodec.Encode** no longer puts its key ID in the Worker failure text.
