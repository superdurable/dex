# Testing durable behavior

Test behavior that crosses a Worker, Client, persistence boundary, wait, Timer, RPC, Stream, or SubFlow against a real Dex Server; a handler-only unit test or a mock cannot prove durable coordination. Test the application's own behavior, not Dex and SDK behavior such as retries, heartbeat timeouts, Worker registration, credentials, and read-after-write.
## Dex facts for tests

- Workers that register the same Flow type in one task queue share its tasks, so a test Worker and another Worker on the same Server and queue take each other's work.
- A Worker drain lets running handlers finish and commit, and a task returned unrun during a clean shutdown uses no retry. An attempt interrupted after delivery, at the drain deadline or on a disconnect, uses a retry. So a crash and a drain test different recovery paths.

## Assertions

- Assert the user-visible SDK error type, the final Flow status, the recovery Step, and the durable state, not just that an error occurred.
- When an external effect has an unknown outcome, test that the code records and handles the unknown state.
- After a successful RPC write, read the same run once; search and Attribute Store tables lag commits and need bounded polling.

## Optional correctness checks

`dexcli visualize` can flag missing or unresolved required locks on writes and publishes, and Attribute writes that may lose updates without a declared lock requirement; see [Declared lock requirements](https://docs.superdurable.io/reference/web/flow-visualization#declared-lock-requirements). `dexcli dev` can drop finished Step and RPC results, so a Step runs again and an RPC caller sees a failure; rerun the tests and check the same final result, one external effect each, and correct state in the rerun Step; see [Worker result loss injection](https://docs.superdurable.io/reference/server/configuration#dev-worker-result-loss).

## Test techniques

- Give each test its own Flow IDs, and wait with bounded polling instead of sleeps.
- Usually keep the business durations and skip the Timer, the Flow timeout included, instead of shortening them; [Skip a Timer](https://docs.superdurable.io/reference/server/runtime-client#skip-a-timer) shows how to select it.
- Test the recovery Step's logic directly; usually do not re-test that Dex schedules it after the retry budget by capping attempts or shortening durations.
- To prove open-Flow compatibility, start a Flow on the old Worker, deploy the new registry, and finish that same run.
