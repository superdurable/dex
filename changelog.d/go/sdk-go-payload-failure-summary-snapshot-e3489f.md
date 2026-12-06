---
section: Fixed
---
- Plaintext payload failure text in Worker errors uses only the category and key ID that the SDK recorded when it created a **PayloadDecodeError**. Later changes to its **Category** or **KeyID** fields no longer change that text.
