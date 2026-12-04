# Client

A handler usually reads and changes its own Flow through its Context, not the Client ([why](../../SKILL.md#commits-and-isolation)); a Client call from a handler also repeats when the method retries. A Step uses an injected Client to act on another Flow: start a top-level Flow, call its RPCs, stop it, or read its state and result, or stop a SubFlow by the ID its Context supplies.

## The Flow owns decisions and status

A Client never writes Flow state directly; beyond that, prefer that the Flow owns its decisions and status. Pass business facts as start input or initial Attributes; Steps and RPC handlers apply the business rules and write the resulting state. Compute a rule-dependent initial status in the first Step.

## Application API contract

Map each operation of the application's API to a Flow start, a typed RPC, a query, or confirmed ingress. The contract never exposes Dex Steps, Channels, Attributes, connection credentials, or other execution internals.

An event from a system the user chose a Connector for arrives through a Connector Trigger. For an event the application receives itself, verify the provider signature or an equivalent proof, deduplicate by the stable provider event ID, and correlate it to its Flow.

## Operations

| Operation | Purpose | Notes |
| --- | --- | --- |
| StartFlow | Start a run with typed input, options, and initial Attributes | Returns once Dex accepts the start. See [error-handling.md](error-handling.md#start-identity-and-duplicate-starts). |
| InvokeRPC | Call a typed Flow RPC | The only application write path for Flow state. See [rpc.md](rpc.md). |
| Client Attribute read | Read committed Attributes and exact map instances | No Worker. See below. |
| WaitForAttributeMatch, WaitForAttributeMapInstanceMatch | Wait until a stored value matches | Needs an active Flow. |
| WaitForStepCompletion | Wait until a named Step execution completes | Returns no Step output. |
| WaitForFlow | Wait for terminal status and output | Can return a long-poll timeout while still open; call again. |
| DescribeFlow | Current or latest run status, type, start time | Does not wait. With a run ID, describes that run. |
| SearchFlows | Find Flows by query over indexed fields | Eventually consistent. |
| StopFlow | Close a run: cancel (default), fail with a reason, terminate, force-complete, or request a graceful completion; the complete types take an output | See [Flow close](flow.md#flow-timeout-completion-and-cancellation). |
| SkipTimer | Make a pending Timer fire | See [timer.md](timer.md#skip-a-timer). |
| TimeTravel | Reset a run to a recorded point as a new run attempt | Operator recovery. See [diagnosis-and-recovery.md](diagnosis-and-recovery.md#operator-recovery). |
| UpdateFlowConfig | Merge supplied Flow configuration fields | Accepted asynchronously. |
| ReadStream, ListStreamMessages, WriteStream | Stream access | Best effort. See [stream.md](stream.md). |

The Client has no direct Attribute write, Channel publish, or pending-message method. Write through typed RPCs. Handle the typed errors in [error-handling.md](error-handling.md#error-families-an-application-handles).

## Runs, reads, and outputs

- A new run under a reused Flow ID inherits nothing from earlier runs: no Attributes, Channel messages, or request IDs, only its start input and initial Attributes.
- History never fails a run; a long-lived run needs no restart to shed history. History is pruned to a window; a record the business must keep lives in Attributes or outside Dex.
- For a stable time, use the Context's Flow start time or, in a Step method, its call's first-attempt time; an RPC has none, so its admission time is the handler's clock reading or a time the caller supplies. A clock reading changes on every retry.
- A Client Attribute read is answered by the Server without a Worker. One read of several keys sees one committed state. It cannot enumerate a map or read Channels; use a read-only RPC for those. With a Run ID, Client reads, DescribeFlow, and StopFlow target only that run, never a newer one.
- A read started after a successful write sees that write, or a later one, in the same run. It does not see the Steps the write triggers or Attribute Store projections.
- Only a COMPLETED Flow has outputs; a failed, canceled, terminated, or Fail/Cancel-timed-out Flow has none, even after an earlier GracefulComplete output.
- Step outputs live only in history; a result a user must see needs a read path: a result Attribute, a read-only RPC, or the completion output.

## Read Attributes from outside a Flow

The Client Attribute read returns committed values of known Attributes and exact AttributeMap instances. It works while no Worker runs, with less latency than an RPC.

- **One call.** There is no single-Attribute method. Separate calls can read different commits, so usually pass every value the response needs in one call. Some SDKs cap reads per call; when one response needs more values from one commit, use a read-only RPC.
- **Closed runs.** It reads the current run, or the latest run when none is open. A closed run stays readable until purged.
- **Committed state.** It never sees writes that a running Step or RPC has staged, hard-delete values included.
- **Registered definitions.** Each definition must be registered by some Flow in the Client's registry. Dex reads by name and does not check that the target Flow declares it, so a same-named Attribute of another type fails to decode.
- **Large values.** The Client hydrates blob-backed values through its BlobCache.
- **Not a wait, not a status.** Use Attribute match to wait, and DescribeFlow for status.
- **Unset values.** Each SDK represents an unset Attribute or instance its own way; see the language file.

Errors (on any error the call returns no values):

- A missing Flow returns Flow not found, never the combined missing-or-inactive error. At a business Get, return not found directly.
- An unregistered or mismatched definition returns a Flow definition error before any request.
- A value that cannot be decoded returns a value mapping error.
- An empty Flow ID, no reads, or a duplicate read fails before any request.

| Choose | When |
| --- | --- |
| Client Attribute read | stored values of known Attributes or exact instances, as they are: an entity snapshot API, a status page, a read after closure, a read that must not depend on Workers |
| Read-only RPC | Flow code must compute or reshape the response; it needs pending messages or every map instance; it must exclude concurrent writers with a lock (active Flow only); it needs more values from one commit than one read call allows |

## Read-after-write

A returned call, a completed future, or a nil error proves only one of three guarantees:

1. **Acceptance.** Dex accepted the request; it may not have processed it.
2. **Read-after-write.** A read started after the write returns sees the write's direct effects or a later state. The read may block until the Server catches up.
3. **Business completion.** The Steps, provider calls, and cleanup the write triggered have finished. A fresh read does not prove this.

| Write | Later read | Guarantee |
| --- | --- | --- |
| RPC that writes Attributes or map instances, hard-delete included | Read-only RPC that loads the same state, or Client Attribute read of the same keys | Strong. Read once; do not poll. |
| RPC that publishes or deletes pending messages | Read-only RPC that loads the Channel | Strong for the pending queue. Another consumer can remove a just-published message. |
| Transactional or locked RPC | Read-only RPC | Strong. Does not wait for triggered Steps or projections. |
| Indexed Attribute write | SearchFlows, CLI search, Dex Web search | Eventual. A miss does not prove the write failed. Confirm with a direct read, or bound a search retry when the index itself is needed. |
| Attribute Store-synced write | External table query | Eventual; never the input of a Flow decision. See [Attribute Store sync](attribute.md#attribute-store-sync). |
| RPC that moves to Steps or cancels | Step-completion wait, Attribute match, or terminal result | Asynchronous business completion. A direct read is not a scheduling barrier. |
| SkipTimer | Timer and Step state; Step completion for the result | The Timer change is readable; Execute runs later. |
| StopFlow | WaitForFlow or DescribeFlow | Closed as soon as it commits. Cleanup and pending projection writes may continue. |
| UpdateFlowConfig | Server or CLI configuration read | Applied once the Flow processes it. Does not recall dispatched work. |

- StartFlow and TimeTravel are not state writes. When the response must prove business acceptance, wait for a named Step or the result.
- Strong read-after-write needs a successful write, a read started afterward, the same Flow, and the right selections. It adds no isolation and does not make a sequence of RPCs atomic.

## Waits

Attribute-match and Step-completion waits observe durable state. They are not an application timeout and not a final result.

- **Request timeout** is the caller's budget for the whole SDK call, across transparent reattachments with the same Request ID. Zero waits until cancellation or a result. Expiry returns the SDK's typed request-timeout error; a later call waits again from current state.
- A wait's Request ID is optional; repeating a wait is safe.
- The Server rejects waits beyond its per-Flow limit ([default limits](flow.md#default-limits)).
- Attribute waits target the active run. If the Flow can close before the wait attaches, handle the error through authoritative state.

Attribute match:

- Missing Attributes never match. Cross-type comparisons never match.
- Strings and Booleans support equal and not equal. Integers and floats support all six comparisons.
- Object, bytes, null, blob-backed, non-finite float, and invalid operands fail.
- Hard-delete Attributes cannot be matched.
- A revision watermark coalesces: a wait for greater than 0 after `0 -> 1 -> 2 -> 3` may return 3. It is not an event stream.

Step completion confirms that one Step execution committed; it does not wait for the Flow. WaitForFlow returns the terminal status and output.

## Lifecycle APIs

- StopFlow cancel, fail, and terminate record different terminal statuses. None proves provider cleanup or projection completion; whoever waits for the stopped Flow reconciles from its terminal state and accepts an earlier report idempotently.
- A later write to a closed run is rejected. Write what the Flow needs before you stop it.
- DescribeFlow on a missing ID, or an ID that is not a Flow, returns Flow not found.
- SearchFlows excludes internal Flow runs. For generic-slot queries see [indexed Attributes](attribute.md#indexed-attributes-and-search).
