---
section: Fixed
---
- Plaintext payload failure text in Worker errors uses only the category and key ID that the SDK recorded when it created a **PayloadDecodeError**. Later changes to its **Category** or **KeyID** fields no longer change that text.
- With Worker error-text encryption on, a Worker keeps only SDK-written hydration diagnostics in plaintext: the **LoadBlobs** omission text and fixed **BlobMessageTooLargeError** text. Other hydration failures, such as a failed **LoadBlobs** call, are encrypted.
- With Worker error-text encryption on, a handler error whose **As** method claims to be an SDK diagnostic is still encrypted.
- A codec error that is a nil **PayloadDecodeError** pointer no longer panics. The key ID of an envelope that **PayloadCodec.Encode** returned and the SDK rejected no longer appears in plaintext Worker text.
