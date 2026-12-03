# Channel and ChannelMap

A Channel is an ordered, durable, typed message queue in one Flow run, consumed by a waiting Step. Use it for commands, approvals, and events. To join parallel branches, use a [Join](patterns/parallel.md#await-parallel-steps).

A ChannelMap partitions one message contract by a runtime key, such as an approval per tool-call ID. Each instance is its own FIFO queue. Instance keys cannot contain `/`.

## Publish

- From outside a Flow, publish only through a typed RPC. The Client has no direct publish.
- Messages published before any Step waits stay pending until a later wait consumes them.

## Wait and consume

| Condition | Proceeds when | Consumes |
| --- | --- | --- |
| ForOne | at least one message is pending | exactly one |
| ForN(n) | at least n are pending | exactly n |
| AtLeast(n) | at least n are pending | every pending message |
| AtMost(n) | at once, even when empty | up to n |
| AtLeastAtMost(min, max) | at least min are pending | from min up to max |

- AtMost does not wait. To wait for at least one message and take up to a limit, use AtLeastAtMost with a minimum of 1.
- Several Steps may wait on one Channel: Dex offers each new message to the waiters in the order their waits started, skipping a wait that needs more than are queued ([waiter order](https://docs.superdurable.io/reference/server/runtime-data#channel-waiter-order)). When it matters which Step receives a message, or consumers wait for different counts, give each its own Channel or ChannelMap key. Different Step types may consume one Channel in different phases of the Flow.
- In Execute, check that the Channel result is present before reading it.
- Consumed messages leave the queue and stay only in the run's recent history window. Keep them in Attributes when the application must show or rebuild them.
- A Step canceled by a decision or an RPC before its Execute commits returns its consumed messages to the front of their queues, in order, so a message can reach Execute twice. Make message processing idempotent, such as keyed by a business ID in the message.
- Any Flow close, such as a StopFlow cancel or a Fail or Cancel Flow timeout, cancels every active Step and drops its consumed messages; graceful completion cancels none. Do not publish work that must survive in the same result that force-closes the Flow (ForceComplete, ForceFail, or a closing ForceCompleteIfChannelsEmpty). Exact cases: [Channel reference](https://docs.superdurable.io/reference/server/runtime-data#canceled-step-messages).
- Before the Flow completes, drain each externally published Channel whose late messages must still be handled, with ForceCompleteIfChannelsEmpty rather than a size check first ([drain Channels](patterns/channels-and-updates.md#drain-channels)). Leave a cancel or withdrawal Channel undrained once the decision is final, so a late cancel cannot override it ([Cancel with child Flows](patterns/control-structures.md#cancel-with-child-flows)).

## Read pending messages

- Handlers always receive Channel sizes, and ChannelMap keys and sizes, without a load. Reading pending message envelopes needs an explicit load of the whole ChannelMap or exact instances.
- Every pending message has a server-assigned message ID.
- A pending-message read is a snapshot: other handlers can consume, delete, or publish meanwhile, and it ignores the current handler's own staged publishes and deletes. To return the queue after a change, compute it from the snapshot and your own changes.

For a durable queue UI, expose a typed read-only RPC that loads the Channel and lists pending messages in FIFO order without consuming them.

## Delete, move, or edit pending messages

- Only a pending message can be deleted. A missing message fails a transactional RPC; from a Step or a non-transactional RPC it is a no-op and the other effects still apply. See [Pending messages](https://docs.superdurable.io/reference/server/runtime-data#manage-pending-messages).
- Steps and timeout handlers may delete a pending message in the same result as Attribute writes, publications, and a decision. A known message ID can be deleted without loading the envelope.
- Dex applies a successful handler's effects in this order: Attribute writes, pending-message deletions, publications, then the decision.
- Editing a message means deleting it and publishing a replacement with a new ID. It does not rewrite history or conversation Attributes.

Move or edit atomically with a transactional RPC. The caller identifies the message by its ID and never resends the original value; an edit also sends the replacement value. A missing message rejects the whole transaction.

```text
rpc moveQueuedMessageToSteeredMessages(messageId)    // transactional, loads queuedMessages
    message = queuedMessages.findPending(messageId)
    if message is absent: fail with Channel-message-not-found
    queuedMessages.delete(messageId)
    steeredMessages.publish(message.value)
```

- Attribute locking already makes an RPC transactional. A deletion without an Attribute lock must select the SDK's transactional RPC option explicitly.
- Transactional validation protects an ID-only move from concurrent consumption, but does not isolate a decision based on the whole snapshot. For that, every cooperating Step and RPC uses one shared Attribute lock.
- Without transactional execution, a missing deletion may be a no-op while the other effects commit. Reconcile from a fresh pending list.
- Channel-message-not-found means the message is no longer pending: consumed, deleted, or moved by an earlier attempt of this call. Pass a stable RPC request ID so a retried move returns its recorded reply; otherwise reload the pending list before deciding, and in a UI let the user choose again.

## Self-check

- Does each Channel have a clear producer, and do consumers that share it take one message each and handle any message the same way?
- Does every Execute check which Condition won before reading a Channel result?
- Are external publications whose late messages must be handled drained before completion, with the atomic complete-if-empty decision?
- Do moves and edits use a transactional RPC that identifies the message by its ID?
- Is conversation history kept in Attributes, not in the queue?
