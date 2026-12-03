# Testing durable behavior

Write application tests when the user asks for them or the project already has tests. Test behavior that crosses a Worker, Client, persistence boundary, wait, Timer, RPC, Stream, or SubFlow against a real Dex Server; a handler-only unit test or a mock cannot prove durable coordination. Without the real Server and provider, record claims about Dex durability, retries, or provider behavior as unverified. Test the application's own behavior, not Dex and SDK behavior such as retries, heartbeat timeouts, Worker registration, credentials, and read-after-write. Read the selected language's testing file for its harness and commands.

## Dex facts for tests

- Workers that register the same Flow type in one task queue share its tasks, so a test Worker and another Worker on the same Server and queue take each other's work.
- A Worker drain lets running handlers finish and commit, and a task returned unrun during a clean shutdown uses no retry. An attempt interrupted after delivery, at the drain deadline or on a disconnect, uses a retry. So a crash and a drain test different recovery paths.

## Assertions

- Assert the user-visible SDK error type, the final Flow status, the recovery Step, and the durable state, not just that an error occurred.
- When an external effect has an unknown outcome, test that the code records and handles the unknown state.
- After a successful RPC write, read the same run once; search and Attribute Store tables lag commits and need bounded polling.

## Optional correctness checks

`dexcli visualize` can flag missing or unresolved required locks on writes and publishes, and Attribute writes that may lose updates without a declared lock requirement; see [Declared lock requirements](https://docs.superdurable.io/reference/web/flow-visualization#declared-lock-requirements). `dexcli dev` can drop finished Step and RPC results, so a Step runs again and an RPC caller sees a failure; rerun the tests and check the same final result, one external effect each, and correct state in the rerun Step; see [Worker result loss injection](https://docs.superdurable.io/reference/server/configuration#dev-worker-result-loss).

## Scenarios to cover

Pick the scenarios that match the application:

- Start a Flow and verify its typed terminal output.
- Replace or restart the Worker while the Flow waits, then verify it continues from durable state.
- If a Step resumes from a heartbeat checkpoint, test that it resumes correctly.
- When the provider confirms a permanent rejection, verify Execute routes to the failure Step itself without retrying.
- Test the recovery Step's logic directly; usually do not re-test that Dex schedules it after the retry budget by capping attempts or shortening durations.
- Test your RPCs' business outcomes, including after the Flow closes when the contract allows reads then.
- Fire and skip Timers. Verify the business deadline and the timeout handler path. Usually keep the business durations and skip the Timer, the Flow timeout included, instead of shortening them; [Skip a Timer](https://docs.superdurable.io/reference/server/runtime-client#skip-a-timer) shows how to select it.
- Give each test its own Flow IDs, and wait with bounded polling instead of sleeps.
- Exercise parallel branches, and SubFlows if any, with a deliberate failure and cancellation.
- Lose a Stream consumer and recover canonical state from a read-only RPC or a Client Attribute read.
- Disconnect after an external effect but before its result reaches Dex, and verify idempotent replay.

### Start retry identity

- Retry a start with the same identity and verify that no duplicate run starts.
- For an AlreadyStarted branch that may reconcile, assert the read follows the failed start and its facts prove the requested condition. Test a snapshot that does not satisfy it as a conflict or unknown outcome.

### Post-start milestones

For an API that promises a committed source-of-truth write, test a new start and a deduplicated start. Delay the commit and assert the response cannot claim the milestone early; then verify the business row. Let the wait budget expire while the Flow continues, retry with the same identity, and assert no replacement execution and no false failure. For an acceptance-only API, assert no wait is issued.

### Downstream start recovery

For an operation that launches separately owned work:

- Accept the owning Flow, end the API request, then replace the Worker before the downstream start. The owning Flow must still start it.
- Crash the Worker after downstream acceptance but before the launching Step commits. Verify the retried start uses the same identity and creates no duplicate.
- Assert downstream retry exhaustion reaches the declared recovery outcome, and the API never issues the dependent start.

### Terminal entity reads

For every entity whose contract allows reads after closure:

- Persist the final snapshot, close the Flow, then call the business Get through the application boundary. Assert the final committed Attributes and map instances for each readable terminal outcome.
- For a nonexistent Flow ID, assert the Get returns the declared not-found result directly, with no status probe, search, history call, retry, or short-timeout wait.
- When the Get uses the Client Attribute read, run the same cases with no Worker running after closure. Assert unset values use the language's unset representation.
- Keep a Worker or service failure distinct from not found.

### Actions, Connectors, and ingress

- Actions: eligibility, a valid, duplicate, or late Action, rejection after the Flow ends, and rejection of an unauthorized caller.
- Summary and Display reads before, during, and after completion.
- Connector Trigger routing and correlation, and each wired Connector Step branch with the Connector mock package's default answers.
- A webhook the application receives itself: an invalid signature writes nothing, and a repeated provider event ID takes effect once.
- An Attribute Store row-key template: the Flow ID to key mapping and a non-matching ID.

### Data and versions

- AttributeMap concurrency: race writers on one instance and verify the lock-protected invariant.
- Attribute Store sync: verify the Flow stays authoritative and the projection reconciles after a transient failure.
- Versions: start a Flow on the old Worker, deploy the new registry, and finish that same Flow run. A test that starts after deployment does not prove open-Flow compatibility.
