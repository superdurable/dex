---
section: Added
---
- The Python CLI encrypts session payloads with the key file in `dex.payload_encryption.key_file` or `DEX_CODEC_KEY_FILE`, and starts `dexcli dev` with `-codec-key-file`. [Ref](cli/README.md#payload-encryption)
- With encryption on, `sessions.summary: auto` leaves out the plaintext session title, and the terminal UI falls back to plain chat. [Ref](cli/README.md#payload-encryption)
