---
section: Added
---
- The TypeScript CLI encrypts session payloads with the key file in `dex.payload_encryption.key_file` or `DEX_CODEC_KEY_FILE`, as the Python CLI does, and starts `dexcli dev` with `-codec-key-file`. [Ref](cli/README.md#payload-encryption)
- TypeScript `forkAgentSession` takes `isSessionSummaryRemoved`, which deletes the new session's indexed session summary in the fork's change.
