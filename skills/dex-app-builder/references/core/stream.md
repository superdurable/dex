# Stream

A Stream carries best-effort, resumable live messages, such as progress or LLM tokens shown in a UI. Delivery that must be durable uses a Channel or an Attribute.

## Streams

- A Stream write is best effort: sent at once outside the commit, never rolled back, dropped without failing the Step when the Stream Store cannot take it, and lost on Server restart or failover.
- A retry writes its deltas again, and a write can reach readers before its progress commits, so readers replace live text with committed state after a stop, a completion, or a Stream loss.

## Guarantees

- A Step write fails at once only on a local encoding or registration error. Dex does not acknowledge storage.
- A retry does not restore unsent buffered text.
- The Server keeps a bounded tail of each Stream and trims older messages. A slow reader can miss trimmed messages.
- Stream capacity is shared by all Flows with the same Flow type and Stream name, not per Flow ID.
- When an operator disables the Stream Store, Client Stream calls fail with FAILED_PRECONDITION and Step writes are dropped.

Consumers rebuild state from Attributes, a read-only RPC, or the Flow result after a loss, refresh, or reconnect.

## Write

- RPC handlers cannot write through their Context. They can use an injected Client.
- A Client write needs a nonempty source. It works even when the Flow does not exist or is inactive.
- Step messages carry the Step execution ID as their source. It is not an idempotency key: attempts share it and every write appends.
- Usually write semantically complete, independent messages directly. Batch when the rate would exhaust the capacity shared per Flow type and Stream name.
- A Client write that fails with RESOURCE_EXHAUSTED because the node or the Stream is full can be retried after a short delay. A single message larger than the Stream allows never fits; do not retry it.

### LLM tokens: use the buffered text writer

When a Step calls a streaming LLM API, create one buffered text writer for the invocation before the request, and pass its write method as the token or delta callback.

- In most SDKs the code only calls write; the SDK flushes the tail. Python synchronous generator Steps must yield an explicit final flush.
- An empty buffer does not heartbeat. Raise the heartbeat timeout for a provider that can stay silent.

## Read

| Path | Order | Blocking | Use |
| --- | --- | --- | --- |
| ReadStream | forward, one message at a time | long-polls for the next write | live tail; resume from a token |
| ListStreamMessages | newest first, a page at a time | returns at once | show recent retained history |

ReadStream:

- An empty token, or one older than the retained head, starts at the current head.
- Pass the returned token unchanged to read the next message.

ListStreamMessages:

- An empty before-page token starts at the retained tail.
- Each nonempty next-page token is an exclusive anchor for older messages, bound to that scope. An empty next-page token marks the end.
- Writes after the first page do not enter the older-page chain.
- If trimming moves the head past the anchor, Dex returns an empty page instead of restarting from the tail.

Stream Store backends, capacities, and limits are in the [Server configuration reference](https://docs.superdurable.io/reference/server/configuration#streams).
