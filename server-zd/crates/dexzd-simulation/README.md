# dexzd-simulation

## Purpose

Deterministic simulation tests that run the server-zd engine against simulated object storage, clocks, Workers, and crashes.

## Apply simulation

The first stage tests `dexzd-apply` without the engine. A seeded model of clients, the owner,
and pull Workers proposes commands. `ApplyChecker` applies each command twice on the committed
state and once on a re-decoded twin, requires identical outcomes, and then checks the state
invariants: lock holders and FIFO waiter order (L1, L3, L4), lost updates on guarded keys (L2),
fresh first snapshots and retained retry snapshots (S5), one result per attempt (S2),
value holder sets and garbage rows (I1),
history event order, the timer index, and agreement of the Flow directory and run records.
Attribute Sync outbox checks cover unacknowledged changes keeping their entries (AS1), acks
deleting only the entries they cover (AS2), and the pending index matching the entries (AS3).
A second stream with its own seeded draws drives one Flow, `account-sync`, that syncs to two
Attribute Stores and receives acks. It never changes the main stream, whose per-seed digests
`regression_seeds_keep_their_main_command_trajectories` pins. A third stream, also with its own
draws, drives `order-recovery-1` and `order-recovery-2`. Their Steps and timeout handlers carry
WaitFor and Execute failure policies, recovery targets, and retry total durations of 1 to 5
seconds. Workers there also report `STARTED_ATTEMPT_INTERRUPTED` failures, fence some failures
on the running task ID, and return attempts they never ran. SearchOrder rows must match the
search documents (SO1).

A run record's active Step type counts must equal a count of its active Step executions, and
exist only while its active Step search mode is not DISABLED. Its search document must list the
Step types that count selects (SA1). The model never changes the mode, so the deterministic
`dexzd-apply` test `random_command_sequences_keep_counts_equal_to_a_full_count` covers mode
switches.

A fourth stream, also with its own draws, drives `history-offload-1` and `history-offload-3`,
whose partitions turn history offload on and off. Each run it starts records an offload choice
of true or false, or none. A run without a choice follows its partition's mode, as runs of older
releases do. The history segment, migration, and local cleanup invariants use each run's choice.
The engine simulation's runs record no choice, which keeps its regression seeds' trajectories.

The Attribute Sync stream also attaches permission mappings to its plain
Attribute batches. They compare post-batch values and accumulate one inline
permission, preserving the main stream's pinned trajectories. Coverage counts
require an applied mapping batch; they do not count projected permission writes or
verify permission preservation. The apply stream has no stored mapping inputs or
permission rebuild oracle, and the engine workload generates no permission mappings.
[Issue #1016](https://github.com/superdurable/dex/issues/1016) tracks those gaps:
varied grants across batches, mappings to stored Attributes outside the batch,
recorded-versus-rebuilt semantic-point hashes, and expected rejections for collected
inputs. The follow-up also includes permission mappings in the engine workload and a
seeded mutant that drops a rebuilt grant and must fail the permission oracle.
Collected mapping inputs and large permission sets are covered by deterministic
`dexzd-apply` regressions.

Worker invocation commands carry the run attempt that dispatched them. Redelivering a result
preserves that stamp across resets, so apply rejects results from abandoned run attempts just
as it does for real Workers. Removing or replacing the stamp can make an old result write an
Attribute while another Step holds its lock, falsely reporting L2. Seeds `10906685018` and
`2204788261` preserve the model correction from #1041, merged in #1043. Both remain pinned at
1,000 commands. Reverting the invocation and redelivery stamps makes `2204788261` fail
L2 at command 984. Seed `10906685018` completes without an invariant failure after retry
retention; it remains a historical case. The current per-seed mutation results follow.

The rebase onto `ec585c0e5` preserves every seed from main and the retry-retention branch.
Isolated mutations run in scratch source copies with fresh compilation of the changed crate.
A completed seed followed by a suite-wide coverage assertion does not count as mutant detection.

| Isolated mutation | Seed | Current detector |
| --- | --- | --- |
| Apply `testdata/seeded-bugs/immediate-reclaim.patch` with `patch -p1`. | `1592590336` | `H4-segment-values`, command 333. |
| Apply `testdata/seeded-bugs/retry-fresh-snapshot.patch`. | `1592590336`, `161503589` | `S5-retained-snapshot`, commands 44 and 26. |
| Remove the history-rebuild return from `mark_attribute_sync_entries`. | none | No regression seed detects it; the deterministic test below does. |
| Remove `\|\| scope.is_replay` from both request-deduplication guards in `command_handlers/client_writes.rs`. | `1592590341` | `apply-error`: replayed command rejected, command 500. |

Seeds `161503589` and `4200525811` complete all 1,000 commands without detecting the
Attribute Sync mutant after lock retention; they remain historical cases for that defect.
Likewise, `476371529` (488 commands) and `476371563` (580 commands) complete without detecting
the replay-deduplication mutant after the Worker fence merge. Seed `879068896` supplied active
detection for both defects until the same-request StartFlow change moved its trajectory; it is
now a historical case for both. No historical seed was removed.

The deterministic `dexzd-apply` tests
`time_travel_replays_synced_references_after_their_values_are_collected` and
`time_travel_replays_child_starts_after_their_referenced_values_are_collected` fail when their
respective recorded-history rebuild skips are removed and pass with the skips present.
[Issue #1033](https://github.com/superdurable/dex/issues/1033) tracks the remaining randomized
Attribute Sync and purging-read coverage gaps. The inline mutations above are local evidence;
the checked-in acceptance runner enforces only its patch set.

```bash
cargo test -p dexzd-simulation                                   # fixed seed set
DEXZD_SIMULATION_SEEDS=500 DEXZD_SIMULATION_COMMANDS=1000 cargo test -p dexzd-simulation
DEXZD_SIMULATION_SEED=1592590336 cargo test -p dexzd-simulation  # reproduce one seed
```

A failing seed prints its seed, the failing command index, and its command sequence immediately.
After shrinking, it prints the shortest sequence found that `replay_commands` reproduces.

The fixed test runs 64 seeds of 400 commands, plus every case in `regression-seeds.txt`.
Each line in that file contains a decimal seed and the command count needed to reach its failure.
The baseline seed also runs for 1,000 commands. The historical replay-deduplication case
`476371563` keeps its original 580-command budget.

Nightly runs set `DEXZD_SIMULATION_BASE_SEED`
to a printed random starting seed, then use `DEXZD_SIMULATION_SEEDS` consecutive seeds and
`DEXZD_SIMULATION_COMMANDS` commands per seed. The single-seed override runs only that seed.
Manual runs accept 1–1,000 random seeds and 1–2,000 commands per seed, with at most 500,000
random commands total. The fixed regression seeds run in addition to that random budget.

When a nightly run fails, download its failure artifact. The first failing seed gets a report
immediately, before shrinking starts. Shrinking is limited to 200 replays or 30 seconds, and the
completed report replaces the initial sequence with the shortest one found. The nightly test
stops after that failure, has a 50-minute command limit, and uploads the log and reports even if
the command fails. Reproduce the failure from `server-zd/` with
`DEXZD_SIMULATION_SEED=<seed> DEXZD_SIMULATION_COMMANDS=<failing index + 1> cargo test -p dexzd-simulation`.
Add `<seed> <failing index + 1>` as a line in `regression-seeds.txt`, then run the fixed test.
The command count keeps failures beyond the default 400 commands in every PR run.

## Engine simulation

The second stage runs the real engine: `EngineNode`, the Flow coordinator registry, and the effect
runner, assembled as the server assembles them. Everything runs on one current-thread Tokio
runtime with paused time, and every choice derives from one seed.

- **Object storage.** One shared `InMemoryObjectStore` has S3 conditional-write semantics. Each
  node process sees it through its own seeded fault layer. The layer injects slow responses,
  HTTP 5xx and 503, 409 conflicts, timeouts, and lost responses. A failed or timed-out write may
  still take effect. A lost response hides only a write that took effect; a write that failed,
  such as a 412, returns its own result. Old-epoch processes produce real 412 races.
- **Processes.** A crash first cuts the process off from storage. Every write runs on a task
  that the shared storage owns, so a write already sent lands even after its process and
  caller are gone: at its normal time, during the successor's recovery, or just after the
  successor starts serving. Some crashes wait until two log writes are in flight. The
  successor's local store is kept, lost (restored from the newest snapshot), or rolled back to
  an earlier copy. Some successors take over while the old-epoch process still runs and writes,
  because their wall clock is ahead. Wall clocks also jump forward and back.
- **Workers and clients.** Simulated pull Workers sit behind the engine's dispatch ports. They
  succeed, fail, hang, run slowly, send heartbeats with and without values, return the same
  attempt's result again, disconnect, or are missing. A WaitFor of a client's Flow may wait for
  a child Flow, which the outbox starts; child Flows start no children of their own. Clients
  start, stop, write, publish, delete, invoke RPCs, and read, retrying unavailable calls with
  the same request ID. They also write and delete a hard-delete Attribute, whose values live in
  object storage.
- **Child-wait probe.** In the fixed set, one probe client per client Flow ID keeps a locking
  `awaitChildResult` RPC in flight on each run whose WaitFor result waits for a child Flow.
  The Worker holds that RPC until the parent's Execute is dispatched or the RPC deadline
  passes. The child's result therefore arrives while a transactional RPC of its parent is
  admitted, and the parent's close hold dry-runs it. Ordinary client RPCs alone produced that
  in only a few of the 64 seeds, so the coverage check failed when unrelated changes moved the
  trajectories. The probe draws only from its own seed, which is the simulation seed mixed
  with a constant. The redeploy, Step failure, and named task queue profiles run no probe.
- **Determinism.** The engine runs frame applies, state reads, and snapshot uploads on the
  calling task (`BlockingWorkPlacement::CallingTaskForTest`), and every engine `select!` is
  biased. Every ID the engine persists comes from one `SeededEngineIdSourceForTest` that all
  processes of a seed share, so the trace keeps engine IDs as minted.
- **Replay checks.** Every node runs with `debug_replay_checks`. Appliers apply each command
  twice and compare the outcomes, and speculative outcomes are compared with committed ones. Any
  difference halts the partition, which fails the seed.

### Invariants

A shadow `ApplyChecker` collects the canonical committed log from every process's applied
frames. It runs the stage-1 checks on every new command, so the lock, snapshot, value, and
directory invariants hold on the committed history. The engine simulation adds these checks:

1. **Acknowledged writes survive.** Every write a client saw succeed is in the canonical log,
   and every recovered store equals the never-crashed twin (invariant 5).
2. **No speculative or stale reads.** Each GetAttributes and GetChannelMessages response, as a
   whole, equals the committed state of the Flow's newest run at a frame its node applied during
   the call. The shadow keeps each client Flow's state history by frame, and the call's window
   runs from the node's applied position when the call began to the one when it returned. A
   value that a later applied write overwrote fails, as does an uncommitted one.
3. **One result per attempt.** The shadow rejects a second applied result (S2). Any frame
   applied again after recovery must reproduce its first outcome exactly. A ledger of every
   task frame that any process sent allows at most one frame per SYNC attempt that its Worker
   may have run; frames the Worker declined or half-closed before running are exempt. The
   summary field `sync_task_frames_checked` counts the SYNC frames it covered.
4. **Locks.** The shadow checks L1 to L4 after every command, and the recovered store passes
   `check_flow` again, including right after a takeover while the old-epoch process still runs.
   A successor replays every batch below its EpochStart before it serves, so its store never
   lags the shadow. The old-epoch process's own store lags once the successor applies frames.
   It passes `check_flow` at each periodic check during the overlap and once more before the
   process is discarded. Each check uses the window points the shadow retained at the store's
   applied position. The summary field `recovered_checks_with_older_window_points` counts checks
   that needed them; `recovered_checks_during_old_epoch_overlap` and `old_epoch_store_checks`
   count the takeover and old-epoch checks.
5. **Recovered runtime equals a never-crashed one.** The twin is the store of a node that
   applied the canonical log and never crashed: the shadow's rows, partition metadata derived
   from the canonical commands, and node metadata. `compare_store_views` compares every column
   family of the node's store with it. Only the four fields that recovery legitimately changes
   are canonicalized: the store lineage, the snapshot number, and each partition's applied
   position and epoch. The twin cannot model the node-local hard-delete upload ledger, so a
   comparison is skipped and counted while the ledger holds uploads. The summary field
   `state_comparisons_skipped_for_upload_ledger` holds the count, and the test prints it on its
   `twin comparisons:` line next to the comparisons that ran. The recovered store equals
   the twin, so timers, method calls, outbox rows, and hard-delete rows match. Every crash
   counts the timers, running attempts, undelivered outbox rows, and pending hard-delete objects
   it interrupts.
   Recovered processes must deliver each interrupted outbox row and delete each interrupted
   hard-delete object from storage. After a crash at a quiet point, the successor never hands
   out again an attempt that the crashed process had handed out; it fails each one as
   STARTED_ATTEMPT_INTERRUPTED, so none is still running a few seconds later. After a calm tail, every due timer has fired, no
   runnable method call is unfinished, and no outbox row or hard-delete object is left waiting.
   Pending calls blocked by a lock holder whose retry is scheduled in the future may remain pending.

A start given an existing store must serve from it unless log cleanup passed the store's
applied positions, or a partition applied nothing while the node has a snapshot
(`store-discarded-without-gap`). The check reads the manifest that the start itself read last,
and also covers a takeover given a standby's store. The summary field
`discarded_existing_stores` counts the explained discards of starts, and the hot standby event
`takeover-discarded-store` those of takeovers.

At every twin comparison, every batch in the log that carries records of a partition, up to
that partition's applied position, must have had its frame finished by some process
(`log-frame-missing`). A batch is in the log unless an EpochStart voided it or it lies past its
closed stream's recorded end. A hot standby's frames feed the shadow too, so a store that skipped
a batch that no other process applied cannot match a twin that lacks it as well. Because a
standby can apply a frame before the serving process does, a check skips the twin comparison
while the shadow holds a frame above the serving store's position, and counts the skip in
`comparisons_skipped_behind_shadow`. The calm tail ends with one more twin comparison, which only
a pending hard-delete upload may skip; a serving store still behind fails with
`store-behind-shadow`. The hot standby profile allows at most 1% skipped comparisons.

The log itself is checked too. Copies of one log position must hold the same commands, and a
partition never applies a new frame below one it already applied. No process applies a frame
whose batch an EpochStart of a newer epoch at a lower seq of the same stream voided
(`voided-batch-applied`).

The fixed seed set also asserts that these checks had something to check. It requires every
fault kind with each effect it can have on a call, such as a timed-out write that did or did
not take effect. It requires every restart mode and every Worker behavior except a repeated
result, which needs the same attempt handed out twice, and crashes during recovery. It also requires 412 races on log and lease objects. An old-epoch window opens only
when a successor's lease write takes effect; the seed set requires log and lease writes that
old-epoch processes started, and frames they applied, inside such a window. Log writes that
landed after their process died are required, along with EpochStarts written below an
already landed batch (the recovery void and fill path) and successors that stopped on an
older-epoch batch at their next seq. Log cleanup deletions, snapshot restores during starts,
and rejected duplicate results are required too. So are crashes that interrupted each kind of
outstanding work, recovered deliveries and deletions of that work, running attempts compared
after the quiet crash, store comparisons right after a recovery, and live runs in the final
state. Recovered-store checks during an old-epoch overlap and checks of old-epoch stores are
required too. Some crashes wait until two log writes are in flight or cross-Flow work is outstanding.
The set must also dry-run a child result for an admitted transactional RPC of its parent.

### Not covered yet

These section 13.1 items need later stages:

- Byte-identical snapshots across dispatches of one attempt, and Step input, locals, and
  condition results unchanged across attempts (section 8.1). The shadow checks only fresh
  and retained retry snapshots (S5).
- Eventual progress of lock waiters beyond the calm-tail check (section 8.3).
- Time travel rebuilds and their hashes (section 8.4); clients do not call ResetFlow, so the
  replay checks verify no time-travel target.
- Value lifecycle beyond I1: I3, liveness, reads within the window, and the G byte limit
  (section 10).
- Store comparisons while the hard-delete upload ledger holds uploads; about 3% of them.
- Hard-delete Attributes that Workers write, and the hard-delete upload ledger after a crash
  between upload and commit (section 10.3).
- Worker Stream writes, and the Worker matching layer, which the simulated Workers bypass.
- More than one node ID, and foreign writers of the manifest and lease.

### Redeploy profile

The fixed set keeps the engine's default history window of 10,000 semantic events and one node
incarnation, so its windows never advance and its log streams never close. A second test,
`redeploys_with_a_short_history_window_keep_every_invariant`, runs the
`RedeploysWithShortHistoryWindow` profile on its own seed group: 16 seeds from `1323171840`
(`0x4ede0000`). The profile changes every trajectory, so the fixed set's seeds and defaults stay
as they are.

- Runs use a four-event semantic history window with a prune chunk of one event, so windows
  advance and prune within a run.
- Half of the restarts and takeovers start a new node incarnation, as a redeploy does. That
  start seals the previous log stream and closes it in the manifest.
- Nodes take no snapshots. A start with a lost store therefore replays every closed stream from
  its first batch, and a kept or rolled-back store replays closed streams after its applied
  position.
- One injected fault fails a start, and a whole-log replay grows with the run. Once more than
  100 log batches have landed, a start's fault probability shrinks in proportion to the batch
  count. A start then expects about as many faults as a start that replays 100 batches.
- Before about half the active-phase crashes, and at every takeover, the process's next log
  write stalls until the process dies and never lands. Before such a crash, the profile waits
  until a later log write lands. That batch then sits above a hole, which the successor's
  EpochStart fills, so the batch is void.

The test requires incarnation changes, starts whose closed-stream replay covered a batch that an
EpochStart voided, pruned semantic events, recovered-store checks during an old-epoch overlap,
old-epoch store checks, and checks that used older window points. The summary fields are
`incarnation_changes`, `closed_stream_replays_over_voided_batches`,
`final_pruned_semantic_events`, `recovered_checks_during_old_epoch_overlap`,
`old_epoch_store_checks`, and `recovered_checks_with_older_window_points`. It reads the same
environment variables as the fixed set, without the regression seeds.

### Step failure profile

The fixed set and the redeploy profile draw no Step failure policies. A third test,
`step_failure_policies_keep_every_invariant`, runs the `StepFailurePolicies` profile on its own
seed group: 32 seeds from `1604386816` (`0x5fa10000`). It uses the fixed set's environment.

- Some Steps let a failed WaitFor proceed to Execute. Others send a failed Execute to a
  `RecoverStep` recovery Step.
- Some retry policies have a total duration of 1 to 5 seconds. Only the retry decision after a
  failure reads it, so a method ends once a retryable failure leaves no time for its next
  attempt. The engine never fails an attempt with `RETRY_DEADLINE`.
- Flow timeouts last 5 to 30 seconds, so they expire before most runs close. Every timeout runs
  a timeout handler, which makes at most two attempts. In 60% of the Flows, a failed handler
  proceeds to `RecoverStep`.

The test requires each outcome that `step_failure_recoveries` counts: `wait-for-proceed`,
`execute-recovery`, `timeout-handler-recovery`, and `retry-total-duration-exhausted`. It also
requires that no committed failure has kind `RETRY_DEADLINE`. It reads the same
environment variables as the fixed set, without the regression seeds.

### Hot standby profile

A fourth test, `hot_standby_takeovers_keep_every_invariant`, runs the `HotStandbyTakeovers`
profile on its own seed group: 16 seeds from `1470103552` (`0x57a00000`). It uses the fixed
set's environment and adds a `HotStandby` process that follows the node's log into its own
in-memory disk. Its object storage view draws the seed's faults like any other process.

- 70% of the crashes of the serving process end in a takeover from the standby instead of a
  restart. A takeover that finds the lease held waits for it and tries again with the standby
  it gets back. 30% of the takeover attempts crash within 300 ms; a process then restarts on the
  standby's disk. After every takeover a new standby starts on an empty disk.
- Half of the restarts and takeovers start a new node incarnation. The standby and its takeover
  share one configuration, so a new incarnation redeploys the standby on its disk first; it then
  follows the old stream across the segment boundary into the new one.
- Every 10 to 40 seconds the standby may crash, keeping or losing its disk, or lose object
  storage entirely for 20 to 150 seconds.
- Every periodic check requires that the standby never reached `Failed`, and that its own
  object storage view never received a put or delete. Transient faults and outages must only
  make it restart.
- After the calm tail, the standby must follow the log again within 300 seconds.
- Each takeover runs the recovery checks: the serving store equals the never-crashed twin, and
  every acknowledged write survives.

The test requires warm takeovers, takeover crashes, standby crashes that keep and lose the
disk, outages, redeploys, incarnation changes, standbys that crossed a segment boundary while
following, twin comparisons right after a warm takeover, checks that saw the standby following
and restarting, and standbys following at the end. `hot_standby_events` counts them. The standby draws from its own seeded stream, so the
other profiles keep their trajectories.

### Named task queue profile

`named_task_queues_keep_every_invariant` runs the `NamedTaskQueues` profile on its own seed
group: 16 seeds from `2052849664` (`0x7a5c0000`). It uses the fixed set's environment without the
child-wait probe. Clients start each Flow on the task queue its Flow ID picks: `order-1` on
`sim-queue-a`, `order-2` on `sim-queue-b`, and `order-3` on the default task queue. The pick draws
nothing, so the workload draws the same choices as the fixed set. SubFlows inherit their parent's
task queue. Queued attempts of named task queues use the `NamedDispatchQueue` index, so restarts
and Claims run over both index kinds, and the DispatchQueue invariant checks each row against its
run's task queue. The test requires queued and started attempts and restarts. One seed of the
profile is in the determinism self-test.

### Create-only object storage

`create_only_storage_with_versioned_mutable_keys_keeps_every_invariant` runs the standard
profile on 8 seeds from `168886272` (`0x0a110000`), and
`hot_standby_takeovers_on_create_only_storage_keep_every_invariant` runs the hot standby profile
on 4 seeds from `168908544` (`0x0a115700`). Their config sets `object_store_semantics` to
`CreateOnlyWithVersionedMutableKeys`. The shared store then rejects `ReplaceIfEtagMatches`, as
Aliyun OSS does, and `AliyunOssObjectStore` replaces the manifest, the registry, and the node
leases through versions. Each physical call waits 1 to 4 ms, so the creates and confirmations of
different processes interleave. Version IDs come from the seed, so a seed reproduces. Both tests
require lease contention, old-epoch overlaps, and fenced or self-stopped processes. The other
tests keep the default semantics, so their trajectories and pins do not change.

### Pinned trajectories

`pinned_seeds_keep_their_canonical_command_trajectories` runs each line of
`engine-regression-seeds.txt`, the first three fixed-set seeds, and the first redeploy-profile
seed. Each seed's `canonical_command_digest` must equal its pinned value. The digest chains
xxh3-128 over every committed command, in the order the shadow accepted them. The pinned values
record the expected trajectories for the current startup fault model. A failing run prints
each moved pin's observed digest in hex.

Any change that moves a regression seed's trajectory can make the seed stop reproducing its
failure. An engine change can do that as well as a workload change. Without the pins, no test
would fail. Draw new choices only in a profile with its own seed group, as the redeploy and Step
failure profiles do. When a pinned digest changes, revert each regression's fix and check that
its seed still fails, or find a new seed. Then update the pinned value.

### Retry-retention digest changes

These pins compare with origin/main at `ec585c0e5` (including #1035, #1037, #1038, and #1043).
Retaining the first snapshot and Attribute locks changes retry admission, later generated
commands, and committed state. The Worker run-attempt fence remains unchanged.

| Apply seed | origin/main digest | Retained-retry digest |
| --- | --- | --- |
| `1592590336` | `0xc032c65b7d382887abdb54a8dc10081e` | `0x4fb6408e5e32919ad0567b5eed0cc872` |
| `476371529` | `0x8b041bf31f0cfdc8d4d2c992310b77c4` | `0x838f5ba3e0a5356ad35de3feff79ff99` |
| `161503589` | `0xfdc6f5e9d426965dd1e11bcdeaf2a302` | `0xa0684ec415cb310ece0515713d408b0f` |
| `879068896` | `0xea49266404f93f45f426b531b7598e71` | `0x8c0b6b1491fd0397842baeca3b9b2745` |
| `4200525811` | `0xa6ab3ea1393afe48be232c77e6ec689d` | `0x522ddc406868c11b874c16a005508739` |
| `10906685018` | `0x9cb23e3676fd45b3fb97bccfddcc508a` | `0x15d90c44d1efee98606154f91fdbf8a2` |
| `2204788261` | `0x11803384e2deeecaa00e6f5b733bef50` | `0x91dfe62ca78c3335086f17473a88ccda` |
| `476371563` | not on main | `0x556ef4870181627f6cd2e95a145dec13` |

All seven existing apply pins move because retry snapshots and lock ownership change the
main command stream. The additional `476371563` case preserves the PR’s historical
replay-deduplication trajectory; its pin also reflects the merged Worker fence.

| Engine seed | origin/main digest | Retained-retry digest |
| --- | --- | --- |
| `3856990760` | `0xb3846383ad09a6ba3b952f2353f99a56` | `0x7ca5c261cc5b5ee764b84d104bfbf44f` |
| `3856990458` | `0x39600634930d1b6fdef7cbf68a81aa7a` | `0x777396ff113b66f0ff11ae9bc7cd6e56` |
| `3856990875` | `0x01ce581ebe0a0fdeb9a4a9113235bc13` | `0xa64613f7311c3b91222fbf2a7fac22c4` |
| `3856990400` | `0xf734970d2a49ba3211ae7df6a57635f9` | `0x5c90f8f67a995cf5a9e21f54884d72e3` |
| `FIRST_SEED` | `0x7b28b4171cc337626f7207ba1f84368b` | `0x35042b471c77b18ee1855f1943097b62` |
| `FIRST_SEED + 1` | `0x6bed232add732552fbd5859d0fab1cb4` | `0x2f362294c24ff4114b49b849915acb25` |
| `FIRST_SEED + 2` | `0x2ce89b4992bfc340317e04f99fa08bf1` | `0x5f472247b17d81d110915823a6682038` |
| `FIRST_REDEPLOY_SEED` | `0xe7153e9c49d2cd40575a73f72640829c` | `0xa330eed649fe9012242114b785ee5ac3` |

`FIRST_SEED` is `3856990208`; `FIRST_REDEPLOY_SEED` is `1323171840`.

All eight engine pins move because retained locks change Step/RPC admission and retry
snapshots change later Worker inputs. Main’s registry-owned RPC tasks, shared deadlines,
in-flight deduplication, and timeout-after-snapshot-read behavior are preserved.

The v1 format pin changes from `cfefd5e7feabc7ad189a1a84cf9adab5` to
`2bdc08183cd17d874252abb5985d4a1c`. The merged generator keeps field 18 and dispatch
reasons from #1037. Retained retry locks change the accounting in the `order-sync` RunRecord
and the snapshot store hash and manifest. Log objects and the workload remain unchanged.
The fixture README is preserved. Full-log replay, snapshot restore, and byte reproduction
verify the regenerated fixture under the pre-1.0 policy.

`3856990458` and `3856990400` originally reproduced the failure of reads of a purging run,
which omitted a hard-delete Attribute right after the purge deleted its object. Each failed
within 120 seconds when the fix was reverted. `3856990760` found that failure first, but a later change to object
storage reads moved its trajectory, so it no longer reproduces it. `3856990875` reproduced it
until the child-wait probe moved its trajectory.
Combining the child-wait probe with later engine changes moved every pin again.
Retaining method snapshots and locks across retries subsequently moved all eight pinned digests.
The four engine regression seeds now serve as historical baseline cases. Fresh checks of
`3856990760`, `3856990458`, `3856990875`, and `3856990400` restored the pre-#847
hard-delete read method and removed the purging-run rejection. All four pass at both 120
and 600 simulated seconds after lock retention, including the two detectors reverified in #1038.
The deterministic `dexzd-engine` tests in `effects::tests::outbox_and_purge_tests` preserve
that coverage:

- `a_crash_after_the_purge_decision_before_object_deletion_purges_after_restart`
- `a_crash_during_object_deletion_purges_after_restart`
- `a_crash_after_object_deletion_before_run_purge_commits_purges_after_restart`

All three fail when the purging-run guard in `read_run` is removed and pass with it present.
Restoring randomized #847 detection is tracked in
[issue #1033](https://github.com/superdurable/dex/issues/1033).

### Related event ID digest change

Step executions now store the event IDs of the event that started them and of their WaitFor
completion, and Step method events report them (issue #1095). The added Step row and history
bytes moved the `FIRST_SEED` pin from `0x35042b471c77b18ee1855f1943097b62` to
`0xc70d6441310a4d8c7851792e0a5204d1`. The other seven pins, including every regression seed,
did not move.

The v1 format pin changes from `2bdc08183cd17d874252abb5985d4a1c` to
`ba2f13425c89f94eee68ca7e8c041c3f`. The regenerated snapshot store, its manifest, and
`state.txt` carry the new Step fields, event context fields, and the history row metadata
field `last_assigned_event_id`. Log objects, the workload, and the fixture README are
unchanged. Before each regeneration, the previous fixture decoded with the new protobuf types.
Adding `last_assigned_event_id` and `RunRecord.max_pruned_event_id` moved no simulation pin.

### Event-counted window digest changes

The history window now counts history events instead of semantic commands, and a small window
prunes at most a tenth of itself at once. The apply model's window of 3 now prunes one event at
a time instead of two semantic commands, so time travel targets and later generated commands
move. Seven of the eight apply pins moved; `476371563` did not. No engine pin moved.

| Apply seed | Previous digest | Event-window digest |
| --- | --- | --- |
| `1592590336` | `0x4fb6408e5e32919ad0567b5eed0cc872` | `0x58796a41816eaa3817a24814b551e3af` |
| `476371529` | `0x838f5ba3e0a5356ad35de3feff79ff99` | `0x109a9ffcc3fe7c0260f7ecc357329572` |
| `161503589` | `0xa0684ec415cb310ece0515713d408b0f` | `0x6445fbc89bf0167a38b4a8c2271968c8` |
| `879068896` | `0x8c0b6b1491fd0397842baeca3b9b2745` | `0xcbef7a91b10ace0118c2bc361d4ed919` |
| `4200525811` | `0x522ddc406868c11b874c16a005508739` | `0x2096fb918ad5dedc18139c1d60a63e55` |
| `10906685018` | `0x15d90c44d1efee98606154f91fdbf8a2` | `0xc974a195c9d758af8d64cf1cc190faa2` |
| `2204788261` | `0x91dfe62ca78c3335086f17473a88ccda` | `0xecb935089cd7e33f4d1614ad50c846d6` |

The moved seeds were checked against the mutations in the table above, one at a time, with
1,000 commands each:

| Mutation | Seed | Detector after the change |
| --- | --- | --- |
| `immediate-reclaim.patch` | `1592590336` | `I1-window-value-reference`, command 99. |
| `retry-fresh-snapshot.patch` | `1592590336` | `S5-retained-snapshot`, command 50. |
| `retry-fresh-snapshot.patch` | `161503589` | `S5-retained-snapshot`, command 26. |
| Remove the history-rebuild return from `mark_attribute_sync_entries`. | `879068896` | `apply-error`: synced Attribute has no live value, command 265. |
| Remove `\|\| scope.is_replay` from both request-deduplication guards. | `879068896` | `apply-error`: replayed command rejected, command 265. |

Dropping the model's run-attempt stamps from invocation commands and from redelivered results
did not make `2204788261` fail before or after this change, so that seed is a historical case
here too. The same mutation found no failure in 128 other seeds of 1,000 commands.

The v1 format pin changes from `e345cf25eaaa7b81f4ab41ac8b3ba446` to
`f416b131c12698176fe51a081f397d04`. The regenerated snapshot store, its manifest, and
`state.txt` carry the run window counters and the history row metadata field
`window_event_count_before`. Log objects, the workload, and the fixture README are unchanged.

### Idle log cleanup digest changes

The periodic snapshot cleanup now also deletes log batches that a published snapshot older than
the deletion delay covers. Before, only a new snapshot ran log cleanup, so an idle node kept
those batches. The added manifest updates and deletions change later commands. Six engine pins
moved; `FIRST_SEED + 1`, `FIRST_SEED + 2`, and `FIRST_REDEPLOY_SEED` did not. With only the
periodic log cleanup disabled, all nine pins keep their previous digests. No apply pin moved.

| Engine seed | Previous digest | Idle-cleanup digest |
| --- | --- | --- |
| `3856990760` | `0x216dab7f1c04e0631e1e6f5f8d48fff3` | `0x153b7b678ce434545188c8476452f1f6` |
| `3856990458` | `0xeb28ce76f9925180180a95aa54e337a8` | `0x17cfb4831963a79bc101209718fa8f49` |
| `3856990875` | `0x10e0d89bc5919fb6b27ad0d2df8828ed` | `0x6e35d749c9254426e19b14357f2b61d8` |
| `3856990400` | `0x9677bd868a00836031d6b0d1045fb1ee` | `0x2e2373b12e04a9a7b36aaa5e3eb2bfbb` |
| `FIRST_SEED` | `0x6835855b420e314659cdaf66091d0703` | `0x835fff9ad57ac0397ae33e500d8162c3` |
| `FIRST_HOT_STANDBY_SEED` | `0x626b65f0c2f0b58987fa3d4fc568ed56` | `0xd044f526afb51e92d249b21b5c61ba77` |

The four engine regression seeds were already historical baseline cases: they did not reproduce
the #847 failure before this change. The deterministic tests in
`effects::tests::outbox_and_purge_tests` keep that coverage. `FIRST_SEED` and
`FIRST_HOT_STANDBY_SEED` (`1470103552`) pin no regression. The hot standby regression seeds are
not pinned; they still pass.

### Pending-close publication digest change

A client ChannelPublish while a natural close waits now fails with FAILED_PRECONDITION and
FLOW_CLOSING and stores nothing (#1458). Before, the message was stored. Seed `3856990760` publishes
in that window, so the rejected command changes the later commands. With only that rejection
disabled, every pin keeps its previous digest. Clearing the outputs of a Flow that does not
complete (#1457) moved no pin. No apply pin moved.

| Engine seed | Previous digest | Pending-close publication digest |
| --- | --- | --- |
| `3856990760` | `0x153b7b678ce434545188c8476452f1f6` | `0xfb67f16a9fceb155788e9de4e4cc110e` |

### Same-request StartFlow digest change

A StartFlow retry with the request ID that started the latest run now returns that run, or
ALREADY_EXISTS, before the ID reuse policy applies (#1551). Before, a reuse policy that allowed
another run started one, and AllowTerminateIfRunning terminated the latest run. The apply
model draws StartFlow request IDs from a pool of four, so the changed replies move every
apply pin. No engine pin moved.

| Apply seed | Previous digest | Same-request digest |
| --- | --- | --- |
| `1592590336` | `0x2eba20c9d0b009634b362b789f433d83` | `0xde71a5d00be995541e752e2277234f20` |
| `476371529` | `0x1b4b85596d7f968dad528d63417a0ef2` | `0xfb5a1b5f3571c8e251d28d4a1647fe45` |
| `161503589` | `0xaf251c8ea221c2a1f1973d9dfd983aff` | `0x89cfc020d33093e9f448d97a6e167d41` |
| `879068896` | `0x8003a440f091ec3c6121d31006e39189` | `0x2d4fc0d1b8ec0b2732b6baff2d5d1687` |
| `4200525811` | `0xe727fb405e0291d4c05d319de46cfff9` | `0xcc7816d6a6bf4e2ba15487c715b522e8` |
| `10906685018` | `0x520bdc64da48af20c90cce59a6b8afd2` | `0xb95beccf7bc5b70317378e10d4b8622a` |
| `2204788261` | `0x6722d637210293c209702c49a160f91a` | `0x6059c273d8270309e9698970a825c1e7` |
| `476371563` | `0x0dc4e6e6bb6eabc28964d2f876421f80` | `0xb0f815948d3907a5ab60c5fecf729811` |
| `1592590450` | `0x730a5b68a4c1d5da88fd1241c7facc78` | `0x7f192f3b6c035aea3631f9f6e3d6ea93` |
| `1592590341` | not pinned | `0x559525ffdfb7b6ea24ef40a52d9edd20` |

The mutations in the current detector table were rerun one at a time. The immediate-reclaim
and retry-fresh-snapshot mutants ran on their table seeds and are still detected. The
Attribute Sync and replay-deduplication mutants ran on all nine previous regression seeds with
their pinned command counts. No regression seed detects the Attribute Sync or the
replay-deduplication mutant any more. The deterministic test
`time_travel_replays_synced_references_after_their_values_are_collected` still fails for the
Attribute Sync mutant. No deterministic test fails for the replay-deduplication mutant, so the
new regression line `1592590341 501` restores its randomized detection. The model-stamp
revert for `2204788261` was not rerun.

The time travel target simulation lost every history page that ended at the 4,096-byte response
limit: in 64 seeds, one seed produced all six such pages. Its small response limit is now 1,024 bytes, which ends
thousands of pages in the default budget at the same cost.

### Recovery read-on digest change

When the EpochStart write of a recovery finds a batch that an older writer stored, recovery now
reads the next seq instead of writing an EpochStart there. Before, it wrote at every later seq,
so a listing that missed many batches spent the write deadline on reads. Seed `3856990400`
reaches that case in a recovery, so the changed object storage requests move its later
commands. With only that change reverted, every pin keeps its previous digest. No apply pin
moved. `3856990400` is a historical baseline case, so no regression loses its seed.

| Engine seed | Previous digest | Recovery read-on digest |
| --- | --- | --- |
| `3856990400` | `0x3c4188f33600e54921e9771df8cf53d3` | `0x5ad6fd0f1548fcce530b0405931f7ab6` |

### Flow timeout restart digest change

A time travel now restarts a restored Flow timeout at the travel time, with the run's full
duration. Before, it kept the deadline from the run's start. The apply model gives some runs a
Flow timeout and time travels them, so their Flow timeouts fire at other commands. Eight apply
pins moved; `476371529` and `476371563` did not. No engine pin moved.

| Apply seed | Previous digest | Flow timeout restart digest |
| --- | --- | --- |
| `1592590336` | `0xde71a5d00be995541e752e2277234f20` | `0xc2a4a957a32a4bec0af32b99aa2c7749` |
| `161503589` | `0x89cfc020d33093e9f448d97a6e167d41` | `0x81fa5777b641e10c442e07863ee3a354` |
| `879068896` | `0x2d4fc0d1b8ec0b2732b6baff2d5d1687` | `0x78b57e3c3ef05ddeac5106f7b2397f26` |
| `4200525811` | `0xcc7816d6a6bf4e2ba15487c715b522e8` | `0x00262f855cb923b79b7e267e025b057a` |
| `10906685018` | `0xb95beccf7bc5b70317378e10d4b8622a` | `0x66d13a86974387c363ec5a9f8bda7dbc` |
| `2204788261` | `0x6059c273d8270309e9698970a825c1e7` | `0xc1d7e712a4452dd3e11771a2a285a442` |
| `1592590450` | `0x7f192f3b6c035aea3631f9f6e3d6ea93` | `0xc510da434a831ba911ac92198fb390a7` |
| `1592590341` | `0x559525ffdfb7b6ea24ef40a52d9edd20` | `0xf8d48d37927a2d832bbd7a0cb340ae55` |

The mutations of the current detector table were rerun one at a time on their seeds, and each
is still detected at the same command:

| Mutation | Seed | Detector after the change |
| --- | --- | --- |
| `immediate-reclaim.patch` | `1592590336` | `H4-segment-values`, command 333. |
| `retry-fresh-snapshot.patch` | `1592590336` | `S5-retained-snapshot`, command 44. |
| `retry-fresh-snapshot.patch` | `161503589` | `S5-retained-snapshot`, command 26. |
| Remove `\|\| scope.is_replay` from both request-deduplication guards. | `1592590341` | `apply-error`: replayed command rejected, command 500. |

The Attribute Sync mutant has no detecting seed and stays as described above.

The model-stamp revert was rerun in a scratch source copy with its own Cargo target. It drops
the run attempt that `invocation_envelope` stamps on invocation commands and the one that a
redelivered result copies. Seed `2204788261` then completes all 1,000 commands without an
invariant failure, as it did after the event-counted window change, so it stays a historical
case. No replacement seed was found: under the same mutation, the 500 seeds from `3000000000`
at 1,000 commands each and every regression seed also completed without an invariant failure.
The deterministic test `worker_commands_keep_their_dispatched_run_attempt_on_redelivery` still
fails on the mutant, because it requires every Worker command to carry its dispatched run
attempt.

Seed `1592590450` (400 commands) was added in #1372 to cover an abandoned history migration. It started no history migration either before or
after this change, so it is a historical case; the seed set still abandons one.

### Pending-close RPC publication rule digest change

An owner now stamps `should_reject_publication_during_pending_close` on every RpcCommitted and
TimeTravel command it builds, and apply rejects a stamped RPC that publishes to a Channel during
a pending close (#2230). Every engine pin moved. Two controls ran: the rejection without the
stamp (`93903b623`) moved no pin, and with only the stamp reverted every pin keeps its previous
digest. These show that the stamp causes the new digests; they do not compare the stamped
trajectories command by command. The four engine regression seeds were already historical
baseline cases before this change: they did not fail with the #847 fix reverted, and the
deterministic `outbox_and_purge_tests` cover that failure. `FIRST_SEED`, `FIRST_SEED + 1`,
`FIRST_SEED + 2`, `FIRST_REDEPLOY_SEED`, and `FIRST_HOT_STANDBY_SEED` pin no regression. So no
pinned seed is an active regression detector, and #847 was not reverted again. The apply model
builds unstamped commands, so no apply pin moved.

| Engine seed | Previous digest | Stamped digest |
| --- | --- | --- |
| `3856990760` | `0x1a31cac8da98bebe555569ea849011f6` | `0xac35d59ef59f127d385b68fd58f8db97` |
| `3856990458` | `0x0f98572c207cd278c2608b1038276e5a` | `0x45039bfaec23ff23764644474747fd79` |
| `3856990875` | `0x7becfe95bcf5b7c8b295de4c2405bf1b` | `0x0c646bb2bcdc594887db798e075a2ac0` |
| `3856990400` | `0xe9a2455b24bfe1f589a766079e67b1b8` | `0x57ebc3bb9e7b7cd3a1111423aa956a65` |
| `FIRST_SEED` | `0x355641fac931a0c4513849497ecc3878` | `0x9c931225c57ab470cce804b73d3482c1` |
| `FIRST_SEED + 1` | `0x9b86932f39f419eebccad7cf14abebd7` | `0x826eaedd98c9d0639bad0cff839bad84` |
| `FIRST_SEED + 2` | `0x9d0b8ede440c1e0ba31f195894f26b20` | `0xa434c09d16b89be9b3d34c36575c181c` |
| `FIRST_REDEPLOY_SEED` | `0xb25da8d0050508150779b54ffd0e3ad0` | `0x3a31ce4b8e648ede3fc4932389ffc5b2` |
| `FIRST_HOT_STANDBY_SEED` | `0x66a018be2e982dea2faefe938e1ac7a2` | `0x80655540ae6c7452fc1d3907bccbbc85` |

### Timer wake gate digest changes

These pins compare with origin/main at `8ee7a87a8`. A TimerArmed effect now wakes a partition
timer service only when the timer's deadline is earlier than the instant the service sleeps
until. Skipped wakes mean fewer timer passes, so TimersFired commands are proposed in a
different order within one instant. Command IDs follow proposal order, so the digests change.
Five engine pins moved; `3856990400`, `FIRST_SEED + 1`, `FIRST_SEED + 2`, and
`FIRST_HOT_STANDBY_SEED` keep their origin/main digests. With only the
gate forced open, every pin shows its origin/main digest. Every invariant and coverage
assertion of the crate passes with the gate. The committed commands were not compared one by
one. The timer service read cursor that the gate builds on moved no pin. No apply pin moved.

| Engine seed | origin/main digest | Wake-gate digest |
| --- | --- | --- |
| `3856990760` | `0xac35d59ef59f127d385b68fd58f8db97` | `0x27140fc90c95fb40bfd9b1e5d4858fe0` |
| `3856990458` | `0x45039bfaec23ff23764644474747fd79` | `0x332153dad9139f952d281b1266975858` |
| `3856990875` | `0x0c646bb2bcdc594887db798e075a2ac0` | `0x55ebb607a462757e9c830a0a6b0b65a5` |
| `FIRST_SEED` | `0x9c931225c57ab470cce804b73d3482c1` | `0xab200e9c36946f0abff79649b528c3d9` |
| `FIRST_REDEPLOY_SEED` | `0x3a31ce4b8e648ede3fc4932389ffc5b2` | `0x3e7d0d867919ed2dc3b1013fb9a51049` |

The four engine regression seeds were checked again with the #847 fix reverted, by removing
the purging-run rejection in `read_run`, on the final gate. `3856990760`, `3856990458`,
`3856990875`, and `3856990400` all pass at 120 and 600 simulated seconds, as they did on an
earlier draft of the gate. None of them is confirmed as a detector, and none was replaced. They
stay historical baseline cases, as before this change. A search for a replacement on the
earlier draft found none: under the same revert, the 400 seeds from `3900000000` at 120
seconds each completed without an invariant failure. The deterministic
`a_crash_after_the_purge_decision_before_object_deletion_purges_after_restart` still fails
with the revert, and
[issue #1033](https://github.com/superdurable/dex/issues/1033) still tracks a randomized #847
detector. `FIRST_SEED` and `FIRST_REDEPLOY_SEED` pin no regression.

### Abandoned hard-delete upload digest changes

These pins compare with origin/main at `fe873808f`. A hard-delete upload batch whose put fails
now deletes only the keys it confirmed it wrote (#2559). Before, it deleted every planned key of
the batch. A put that fails with an error keeps its pending record, which recovery checks at
the next partition rebuild. A clear removes one record per listed key instead of every record
of that key. The simulation injects faults on these puts, so an abandoned batch and a later
recovery now send different `delete_many` calls, and later commands move. Four engine pins
moved;
`FIRST_REDEPLOY_SEED` and the four engine regression seeds keep their origin/main digests.
No regression-seed pin moved, so no regression loses its seed. `FIRST_SEED`, `FIRST_SEED + 1`,
`FIRST_SEED + 2`, and `FIRST_HOT_STANDBY_SEED` pin no regression. Every other engine simulation
test passes with the change. No apply pin moved.

| Engine seed | origin/main digest | Abandoned-upload digest |
| --- | --- | --- |
| `FIRST_SEED` | `0xab200e9c36946f0abff79649b528c3d9` | `0xe5a48e39c9d12282b6c38b72545f1482` |
| `FIRST_SEED + 1` | `0x826eaedd98c9d0639bad0cff839bad84` | `0xf9cd482cecdb57726c25a4a0b45b9cda` |
| `FIRST_SEED + 2` | `0xa434c09d16b89be9b3d34c36575c181c` | `0x6647dbb758d3cc02ab0e7a20fdd3799a` |
| `FIRST_HOT_STANDBY_SEED` | `0x80655540ae6c7452fc1d3907bccbbc85` | `0x1fea2c86a4d58b171125f20be390187a` |

### Running

```bash
cargo test -p dexzd-simulation --test engine_simulation         # 64 seeds of 120 s, 1-2 minutes
DEXZD_SIMULATION_SEEDS=1000 DEXZD_SIMULATION_SECONDS=600 \
  cargo test -p dexzd-simulation --test engine_simulation \
  the_engine_keeps_every_invariant_through_faults_and_crashes -- --exact     # longer budget
DEXZD_SIMULATION_SEED=7 cargo test -p dexzd-simulation --test engine_simulation \
  the_engine_keeps_every_invariant_through_faults_and_crashes -- --exact --nocapture
DEXZD_SIMULATION_SEED=3856990214 DEXZD_SIMULATION_FAULT_PERCENT=5 \
  cargo test -p dexzd-simulation --test engine_simulation \
  the_engine_keeps_every_invariant_through_faults_and_crashes -- --exact --nocapture
DEXZD_SIMULATION_SEED=1323171844 cargo test -p dexzd-simulation --test engine_simulation \
  redeploys_with_a_short_history_window_keep_every_invariant -- --exact --nocapture
DEXZD_SIMULATION_SEED=1604386820 cargo test -p dexzd-simulation --test engine_simulation \
  step_failure_policies_keep_every_invariant -- --exact --nocapture
```

`DEXZD_SIMULATION_SEEDS` and `DEXZD_SIMULATION_SEED` also select the apply simulation's seeds
when both tests run. A failing seed prints its reproduction command and the last 400 trace events.
`DEXZD_SIMULATION_FAULT_PERCENT` overrides the engine simulation's sampled object-storage fault
rate for a targeted run; omit it for the fixed and nightly seed sets.
`DEXZD_SIMULATION_PRINT_EVENTS=1` prints the trace tail of a passing seed. A self-test runs seeds,
including one seed of each other profile, twice and requires identical raw traces, final local
stores, and stored objects, leases included. It compares the two final local stores with `compare_store_views` and no canonicalized
fields.

`DEXZD_SIMULATION_BASE_SEED` replaces the fixed set's first seed, so a run covers
`DEXZD_SIMULATION_SEEDS` consecutive seeds from there. Every run except a single-seed run also
covers each line of `engine-regression-seeds.txt`: a decimal seed and the active seconds it
failed with. A seed in both runs for the longer active phase, whose trajectory starts the same. `DEXZD_SIMULATION_FAILURE_DIR` names a
directory that receives a `<seed>.txt` report for a failing seed before the test panics. Each
report holds the violation, the reproduction command, and the last 400 trace events.

### Nightly

The nightly workflow picks separate random base seeds for head and the latest release, then
partitions each target's consecutive seed ranges without overlaps or omissions. Head uses a
32-bit base; the release adds 2³³ to its own random 32-bit base, keeping the targets' random
ranges disjoint. Checked-in regression seeds still run on both targets.
Its apply jobs run 500 random seeds of 1,000 commands across
five shards of 100 seeds. Its standard engine jobs run 250 random seeds of 300 simulated
seconds across three shards of 83, 83, and 84 seeds. Each shard also runs the checked-in
regression cases and retains the suite's coverage assertions. Manual inputs still specify the
total seed budget: apply shards contain at most 100 seeds, and engine shards remain at least
64 seeds. Manual engine runs accept 64–1,000 seeds and 60–1,200 seconds per seed, with at
most 75,000 simulated seconds in total.

Nightly test builds use `CARGO_PROFILE_DEV_OPT_LEVEL=1`. This optimizes the simulation and its
dependencies while retaining the test profile's debug assertions and overflow checks.
Compilation has a separate 25-minute command limit, followed by the
apply suite's 50-minute limit or each engine suite's 55-minute limit. The job limit is 90 minutes,
leaving time for setup and artifact uploads. Sharding preserves the total random workload;
regression cases run in every shard, so regression coverage increases.
These jobs build without the regular CI cache, whose unoptimized artifacts use a different
Cargo profile and cannot satisfy the optimized build.

Every successful seed prints `simulation completed seed: <seed>`. The workflow uses the
runner from its own commit for both refs. For releases predating this output, the runner adds
only this print to the successful test-loop branch before compiling; unknown test layouts fail
explicitly. No production source, seed trajectory, or coverage assertion is changed.

The command runner streams output to the job log and an artifact file. It records wall time
and distinguishes `timeout`, `invariant failure`, `command failure`, `acceptance failure`, and
`interrupted` from `success`. A simulation that exits successfully without completing a seed
fails with `no completed seeds`; builds and seeded-bug acceptance do not require seed progress.
Only the acceptance runner's anchored `Timed out after` marker identifies a nested timeout;
the older baseline's ambiguous failure text remains an acceptance failure.
On timeout the runner kills the command's process group and prints the base seed and last
completed seed, or `none` if no seed finished. A recorded invariant failure always takes
precedence, including `invariant failure (timed out while shrinking)` when shrinking times out.
The original invariant report remains in the failure artifact. The summary
includes the shard base seed, seed count, elapsed seconds, last completed seed, failing seeds'
reproduction commands, and the standard engine's `twin comparisons:` line. Build and test logs
are uploaded even when a command fails. Build results have separate output keys and summary
lines, so an interrupted simulation cannot report its build's success. Run
`make server-zd-simulation-runner-test` from the repository root to check process supervision,
release instrumentation, and seed partitioning. A separate PR workflow runs these tests when
the runner or its workflow changes; nightly simulation jobs do not depend on that test job.

A separate nightly job runs the redeploy profile with its own random base seed: 48 seeds of 300
simulated seconds. Its seeds can cost more than the fixed set's
because lost-store starts replay the whole log. Manual runs accept 16–1,000 seeds and 60–600
seconds per seed, with at most 20,000 simulated seconds in total. The job has the same
55-minute command limit, failure reports, and summary as the fixed set's job.

Another nightly job runs the Step failure profile the same way, with its own random base seed,
48 seeds of 300 simulated seconds, and the redeploy job's limits.

A fourth profile job runs the hot standby profile the same way: 48 seeds of 300 simulated
seconds with the redeploy job's limits. A release that predates the profile skips it.

Every nightly simulation job, including the apply simulation and seeded-bug acceptance, runs on
two refs. One is the workflow's commit, which is main for scheduled runs. The other is the
latest stable server-zd release: the newest `server-zd/vX.Y.Z` tag in version order.
Pre-release tags such as `server-zd/v1.0.0-rc1` never count, as with the release image's
`latest` tag. A resolver job finds that tag at run time. Until a stable release tag exists, it
logs that and runs only the workflow's commit. Failures on the released line therefore show up apart from changes on main.
A release that predates the redeploy profile skips that job with a log line. Each job's summary
and failure artifact name the ref they ran on.
