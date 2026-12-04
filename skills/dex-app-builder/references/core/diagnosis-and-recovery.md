# Diagnosis and operator recovery

## Diagnosis

Inspect the Flow in Dex Web ([web.md](web.md#diagnose-with-dex-web)): active Steps, pending reasons, routing, and history. Or use `dexcli flow summary`, `state`, `history`, or `inspect` for a bounded JSON view; add `--no-hydrate` when payloads are not needed or are sensitive.

| Symptom | Check |
| --- | --- |
| Step pending: waiting for a Worker | No Worker of the Flow type took it. Check Worker health, slot use, and scaling. |
| Step pending: waiting for a Worker that supports this Step type | Connected Workers lack that Step type. Deploy one that registers it. |
| Step pending: waiting for locks | Another Step or transactional RPC holds a lock. Find the holder and narrow lock scope. |
| RPC returns UNAVAILABLE | No Worker took it within the dispatch wait. |
| RPC returns FAILED_PRECONDITION naming the RPC | No connected Worker registers that RPC name. |
| Unknown Flow, Step, RPC, or resource | Compare the Worker registry and schema with the run's stable names. |
| Flow does not advance | Inspect WaitFor Conditions and pending Channel, Timer, or SubFlow state. |
| Repeated side effect | Inspect attempts and heartbeat checkpoints. Make Execute idempotent or add compensation. |
| Failure after Worker replacement | In-memory correctness state, incompatible codecs, removed Step types, or changed schemas. |
| Large value or hydration failure | Client and Worker blob cache configuration and matching codecs. |
| Lost progress in a UI | The UI treated a best-effort Stream as durable state. |
| Stale queue mutation | Reload pending messages. A consumed message ID cannot be reused. |

## Time travel

- Time travel restarts a run from an earlier point under the same Run ID. Steps after the point run again, with their external calls; RPC handlers never run again. External effects and child Flows are not undone. A closed run can reopen, so a terminal status is not final.
- Time travel restores Attributes except hard-delete ones, which keep their current value or absence.
- Choose write reapply, which applies later input again, explicitly; its default differs between Dex Web, dexcli, and the Client. See [application.md](application.md#steps-that-already-wait).
- An effect that must repeat after time travel needs an application-owned discriminator in its key.

## Operator recovery

Before a mutation the user asked for, resolve the exact current run and run attempt; use an application RPC or one explicit dexcli operation, with its confirmation flag.

CLI success fields such as `updated` or `skipped` acknowledge acceptance only; see [client.md](client.md#read-after-write).

Time travel (reset):

- Use it after a code fix, when replaying from a safe Step boundary will not duplicate an unprotected side effect.
- Keep the original Flow ID and operation identity, and reconcile provider objects and accepted writes first; IDs created after the point can change ([IDs across repeats](step.md#ids-across-repeats)).
- It cannot add a missing method boundary or rewrite the original start options. Decide whether replaying later writes is safe before you skip them.
- Available points and what it restores: [time travel reference](https://docs.superdurable.io/reference/server/runtime-client#time-travel).

Clone fork:

- It creates a new Flow, with its own Flow ID, from another run's state at a point. It copies the Attributes, pending Channel messages, Steps, and waits of that point, not history. The source keeps running.
- Keep the new Flow ID, Request ID, and options stable across retries.
- Steps running at the point run again in the new Flow. Decide per effect: key it by the new Flow ID when the fork must make its own effect; keep the source's key when the fork must not repeat an effect the source made.

| Need | Use |
| --- | --- |
| Return the same Flow to an earlier point after a fix | Time travel |
| Keep the original Flow running and branch a new one | Clone fork |
| Try another path from a past point and keep the original | Clone fork |
| Start a Flow from fresh input with no source state | StartFlow |

When Workers pick Flows by task queue, such as for an agent session, give the fork its own task queue, and fork an agent session with the agent session fork, not a raw clone fork.

SubFlow reset policy: a restored or copied Step may wait on a SubFlow Condition, and the policy decides whether that wait attaches to the original child, restarts it, fails, or rejects the call. A restart repeats the child's start, so the child's external effects need idempotency keys. Pick the policy explicitly when the default does not fit; see [time travel](https://docs.superdurable.io/reference/server/runtime-client#sub-flows-across-a-time-travel) and [clone fork](https://docs.superdurable.io/reference/server/runtime-client#sub-flows-across-a-clone-fork). Clone fork details: [reference](https://docs.superdurable.io/reference/server/runtime-client#clone-fork).

Do not cross an external side effect unless it is idempotent, compensated, or explicitly safe to repeat. If no safe boundary exists, add an explicit recovery or compensation Step. Do not replace the business resource or Flow ID just to escape a failed history.
