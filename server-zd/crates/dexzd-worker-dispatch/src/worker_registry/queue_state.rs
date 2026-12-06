// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Queue lifetime, waiting dispatches, and bounded same-Flow affinity.

use super::*;
use prometheus_client::metrics::gauge::Gauge;

/// One matching queue: a sticky queue or a Flow type queue inside one task queue of a tenant.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct MatchingQueueKey {
    pub(super) tenant_id: u64,
    /// The task queue; empty for the default task queue.
    pub(super) task_queue: String,
    /// The app Worker ID of a sticky queue, or the Flow type.
    pub(super) queue_name: String,
}

impl MatchingQueueKey {
    pub(super) fn new(tenant_id: u64, task_queue: &str, queue_name: &str) -> Self {
        Self {
            tenant_id,
            task_queue: task_queue.to_owned(),
            queue_name: queue_name.to_owned(),
        }
    }
}

/// A dispatch waiting for an idle stream, with the streams it must not be offered.
pub(super) struct QueueWaiter {
    pub(super) wakeup: Arc<Notify>,
    /// The waiter's task type; the unsupported type cache is consulted at wake time.
    pub(super) task_type: TaskTypeKey,
    /// Workers and streams that declined or failed this dispatch.
    excluded_worker_ids: HashSet<String>,
    excluded_streams: HashMap<Uuid, Instant>,
}

impl QueueWaiter {
    /// Returns whether this dispatch's own exclusions allow `worker` at `now`.
    pub(super) fn can_use(&self, worker: &WorkerStream, now: Instant) -> bool {
        !self.excluded_worker_ids.contains(&worker.app_worker_id)
            && self
                .excluded_streams
                .get(&worker.id)
                .is_none_or(|until| *until <= now)
    }
}

/// How one Worker attempt of a dispatch ended.
pub(super) enum AttemptOutcome {
    Final(Box<DispatchOutcome>),
    Capacity,
    UnknownName,
    /// The Worker declined the task for another reason before any output.
    Disconnected,
    /// The Worker took the task and its stream ended before any output; it may have run it.
    LostBeforeOutput,
}

impl AttemptOutcome {
    /// Returns whether the Worker declined the task before running it.
    pub(super) fn is_declined(&self) -> bool {
        matches!(
            self,
            Self::Capacity | Self::UnknownName | Self::Disconnected
        )
    }
}

/// One dispatch's exclusions and failure reasons across its sticky and fallback queues.
pub(super) struct SearchState {
    pub(super) excluded_worker_ids: HashSet<String>,
    pub(super) excluded_streams: HashMap<Uuid, Instant>,
    pub(super) capacity_backoffs: HashMap<Uuid, Duration>,
    pub(super) unavailable: bool,
    pub(super) unknown: bool,
}

impl SearchState {
    /// Returns the outcome of a search that found no Worker to run `request`.
    pub(super) fn no_worker_outcome(
        &self,
        request: &DispatchRequest,
        has_only_unsupported_streams: impl FnOnce() -> bool,
    ) -> DispatchOutcome {
        let is_unsupported_everywhere = self.unknown || has_only_unsupported_streams();
        if is_unsupported_everywhere && !self.unavailable {
            return DispatchOutcome::DispatchError {
                reason: DispatchTaskErrorReason::UnknownName,
                detail: request.unknown_name_detail(),
            };
        }
        DispatchOutcome::DispatchError {
            reason: DispatchTaskErrorReason::NoWorkerAvailable,
            detail: "no Worker accepted the task".to_owned(),
        }
    }
}

pub(super) struct QueuedTaskMetric {
    gauge: Gauge,
    is_waiting: bool,
}

impl QueuedTaskMetric {
    pub(super) fn new(gauge: Gauge) -> Self {
        gauge.inc();
        Self {
            gauge,
            is_waiting: true,
        }
    }

    pub(super) fn set_waiting(&mut self, should_wait: bool) {
        if should_wait && !self.is_waiting {
            self.gauge.inc();
        } else if !should_wait && self.is_waiting {
            self.gauge.dec();
        }
        self.is_waiting = should_wait;
    }
}

impl Drop for QueuedTaskMetric {
    fn drop(&mut self) {
        if self.is_waiting {
            self.gauge.dec();
        }
    }
}

impl QueuePick {
    pub(super) fn without_worker(has_streams: bool, next_backoff_end: Option<Instant>) -> Self {
        Self {
            worker: None,
            is_sticky_declined: false,
            has_streams,
            next_backoff_end,
        }
    }

    pub(super) fn sticky_declined() -> Self {
        Self {
            worker: None,
            is_sticky_declined: true,
            has_streams: false,
            next_backoff_end: None,
        }
    }
}

impl QueueLease {
    /// Starts one queue search without locking; it counts as a queue user only while it waits.
    pub(super) fn new(
        dispatch: &WorkerDispatch,
        key: MatchingQueueKey,
        waiter_sequence: u64,
    ) -> Self {
        Self {
            dispatch: dispatch.clone(),
            key,
            waiter_sequence,
            wakeup: Arc::new(Notify::new()),
            is_waiting: false,
            has_picked: false,
        }
    }
}

impl Drop for QueueLease {
    fn drop(&mut self) {
        if !self.is_waiting {
            return;
        }
        let mut guard = self.dispatch.lock_registry();
        let registry = &mut *guard;
        let woken_for = registry.end_wait(&self.key, self.waiter_sequence);
        registry.settle_waiting_user(&self.key, true, false);
        // A dispatch that ends after its wakeup hands that wakeup to another waiter.
        registry.pass_on_wakeup(woken_for, None, Instant::now());
    }
}

impl QueueState {
    pub(super) fn new() -> Self {
        Self {
            stream_ids: HashSet::new(),
            idle: BTreeMap::new(),
            affinity: HashMap::new(),
            affinity_order: std::collections::VecDeque::new(),
            rpc_waiters: BTreeMap::new(),
            step_waiters: BTreeMap::new(),
            woken_waiter_streams: HashMap::new(),
            users: 0,
        }
    }

    /// Registers `lease` in dispatch order until a stream it may use becomes idle.
    pub(super) fn start_waiting(
        &mut self,
        lease: &mut QueueLease,
        task_type: TaskTypeKey,
        excluded_worker_ids: HashSet<String>,
        excluded_streams: &HashMap<Uuid, Instant>,
    ) {
        let waiters = match task_type.kind {
            TaskKind::Rpc => &mut self.rpc_waiters,
            TaskKind::Step => &mut self.step_waiters,
        };
        waiters.insert(
            lease.waiter_sequence,
            QueueWaiter {
                wakeup: lease.wakeup.clone(),
                task_type,
                excluded_worker_ids,
                excluded_streams: excluded_streams.clone(),
            },
        );
        lease.is_waiting = true;
    }

    /// Unregisters a waiter.
    ///
    /// Returns the stream named by the wakeup that removed the waiter first, or `None` when the
    /// waiter was still registered or every waiter was woken. The caller owes that stream's
    /// wakeup to another waiter unless it takes that stream; see `pass_on_wakeup`.
    pub(super) fn remove_waiter(&mut self, waiter_sequence: u64) -> Option<Uuid> {
        if self.rpc_waiters.remove(&waiter_sequence).is_some()
            || self.step_waiters.remove(&waiter_sequence).is_some()
        {
            return None;
        }
        self.woken_waiter_streams.remove(&waiter_sequence)
    }

    pub(super) fn wake_all_waiters(&mut self) {
        let rpc_waiters = std::mem::take(&mut self.rpc_waiters);
        let step_waiters = std::mem::take(&mut self.step_waiters);
        for waiter in rpc_waiters.into_values().chain(step_waiters.into_values()) {
            waiter.wakeup.notify_one();
        }
    }

    /// Drops the Flow's preference for `worker_id`, as for a pick that never received the task.
    pub(super) fn forget_affinity(&mut self, flow_id: &str, worker_id: &str) {
        if self
            .affinity
            .get(flow_id)
            .is_some_and(|(preferred, _)| preferred == worker_id)
        {
            self.affinity.remove(flow_id);
        }
    }

    pub(super) fn remember(&mut self, flow_id: &str, worker_id: &str, duration: Duration) {
        if flow_id.is_empty() {
            return;
        }
        let now = Instant::now();
        let expiry = now + duration;
        // Updating in place keeps the common same-Worker pick free of allocations under the lock.
        match self.affinity.get_mut(flow_id) {
            Some((current_worker_id, current_expiry)) => {
                if current_worker_id != worker_id {
                    worker_id.clone_into(current_worker_id);
                }
                *current_expiry = expiry;
            }
            None => {
                self.affinity
                    .insert(flow_id.to_owned(), (worker_id.to_owned(), expiry));
            }
        }
        self.affinity_order.push_back((flow_id.to_owned(), expiry));
        while let Some((oldest_id, oldest_expiry)) = self.affinity_order.front() {
            let current = self
                .affinity
                .get(oldest_id)
                .map(|(_, current_expiry)| *current_expiry);
            if current == Some(*oldest_expiry) && *oldest_expiry > now {
                break;
            }
            if current == Some(*oldest_expiry) {
                self.affinity.remove(oldest_id);
            }
            self.affinity_order.pop_front();
        }
        while self.affinity.len() > 10_000 {
            let (oldest_id, oldest_expiry) = self
                .affinity_order
                .pop_front()
                .expect("affinity order has current entries");
            if self
                .affinity
                .get(&oldest_id)
                .is_some_and(|(_, current_expiry)| *current_expiry == oldest_expiry)
            {
                self.affinity.remove(&oldest_id);
            }
        }
        if self.affinity_order.len() > 20_000 {
            let affinity = &self.affinity;
            self.affinity_order.retain(|(flow_id, expiry)| {
                affinity
                    .get(flow_id)
                    .is_some_and(|(_, current_expiry)| current_expiry == expiry)
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dexzd_clock::SystemWallClock;
    use dexzd_protocol::dex::InvokeWaitForMethodRequest;
    use futures::FutureExt;

    #[tokio::test]
    async fn empty_queue_leases_and_absent_sticky_queues_are_removed() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let mut lease = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let queue_count = || {
            dispatch
                .inner
                .registry
                .lock()
                .expect("registry lock")
                .queues
                .len()
        };
        assert_eq!(
            queue_count(),
            0,
            "a search that has not picked uses no queue"
        );
        assert_eq!(pick(&dispatch, &mut lease, "flow", &[]), None);
        assert_eq!(queue_count(), 1, "a waiting search keeps its empty queue");
        drop(lease);
        assert!(
            dispatch
                .inner
                .registry
                .lock()
                .expect("registry lock")
                .queues
                .is_empty()
        );
        for index in 0..64 {
            let mut handle = dispatch
                .dispatch(DispatchRequest {
                    tenant_id: 0,
                    flow_id: format!("flow-{index}"),
                    flow_type: "Flow".to_owned(),
                    task_queue: String::new(),
                    sticky_app_worker_id: Some(format!("absent-{index}")),
                    payload: DispatchTaskPayload::WaitFor(InvokeWaitForMethodRequest::default()),
                    deadline: SystemTime::now() + Duration::from_secs(1),
                    sticky_wait: Some(Duration::ZERO),
                    dispatch_wait: Some(Duration::from_millis(1)),
                    partition: None,
                    caller_hand_out_by: None,
                    caller_gate: None,
                })
                .expect("dispatch starts");
            assert!(matches!(
                handle.next().await,
                Some(DispatchEvent::Completed(DispatchOutcome::DispatchError {
                    reason: DispatchTaskErrorReason::NoWorkerAvailable,
                    ..
                }))
            ));
        }
        assert!(
            dispatch
                .inner
                .registry
                .lock()
                .expect("registry lock")
                .queues
                .is_empty()
        );
    }

    #[test]
    fn last_worker_disconnect_removes_its_queue() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let (output, _) = mpsc::unbounded_channel();
        let (close, _) = watch::channel(false);
        let worker = Arc::new(WorkerStream {
            id: Uuid::now_v7(),
            tenant_id: 7,
            queue_keys: vec![MatchingQueueKey::new(7, "", "Flow")],
            task_queue: String::new(),
            backlog_flow_types: vec!["Flow".to_owned()],
            app_worker_id: "worker".to_owned(),
            slot: StreamSlot::Legacy,
            output,
            close,
            state: Mutex::new(WorkerState::default()),
        });
        {
            let mut registry = dispatch.inner.registry.lock().expect("registry lock");
            let queue = registry
                .queues
                .entry(MatchingQueueKey::new(7, "", "Flow"))
                .or_insert_with(QueueState::new);
            queue.stream_ids.insert(worker.id);
            queue.users += 1;
            registry
                .worker_stream_ids
                .insert((7, "worker".to_owned()), HashSet::from([worker.id]));
            registry.streams.insert(worker.id, worker.clone());
            registry.add_idle(&worker);
        }
        dispatch.disconnect(worker.id);
        let registry = dispatch.inner.registry.lock().expect("registry lock");
        assert!(registry.queues.is_empty());
        assert!(registry.worker_stream_ids.is_empty());
    }

    #[test]
    fn affinity_order_evicts_old_flows_and_compacts_repeated_updates() {
        let mut queue = QueueState::new();
        for index in 0..10_001 {
            queue.remember(&format!("flow-{index}"), "worker", Duration::from_secs(30));
        }
        assert_eq!(queue.affinity.len(), 10_000);
        assert!(!queue.affinity.contains_key("flow-0"));
        assert!(queue.affinity.contains_key("flow-10000"));
        for _ in 0..25_000 {
            queue.remember("hot-flow", "worker", Duration::from_secs(30));
        }
        assert!(queue.affinity_order.len() <= 20_000);
    }

    // These tests drive the wakeup races directly; the gRPC API cannot order them deterministically.
    fn register_busy_stream(dispatch: &WorkerDispatch, app_worker_id: &str) -> Arc<WorkerStream> {
        let (output, _) = mpsc::unbounded_channel();
        let (close, _) = watch::channel(false);
        let worker = Arc::new(WorkerStream {
            id: Uuid::now_v7(),
            tenant_id: 7,
            queue_keys: vec![MatchingQueueKey::new(7, "", "Flow")],
            task_queue: String::new(),
            backlog_flow_types: vec!["Flow".to_owned()],
            app_worker_id: app_worker_id.to_owned(),
            slot: StreamSlot::Legacy,
            output,
            close,
            state: Mutex::new(WorkerState {
                is_busy: true,
                ..WorkerState::default()
            }),
        });
        let mut registry = dispatch.inner.registry.lock().expect("registry lock");
        let queue = registry
            .queues
            .entry(MatchingQueueKey::new(7, "", "Flow"))
            .or_insert_with(QueueState::new);
        queue.stream_ids.insert(worker.id);
        queue.users += 1;
        registry.streams.insert(worker.id, worker.clone());
        worker
    }

    /// Returns the picked stream's Worker ID, or `None` after registering `lease` as a waiter.
    fn pick(
        dispatch: &WorkerDispatch,
        lease: &mut QueueLease,
        flow_id: &str,
        excluded_worker_ids: &[&str],
    ) -> Option<String> {
        pick_excluding(
            dispatch,
            lease,
            flow_id,
            excluded_worker_ids,
            &HashMap::new(),
        )
    }

    /// Like `pick`, with streams in capacity backoff until the given times.
    fn pick_excluding(
        dispatch: &WorkerDispatch,
        lease: &mut QueueLease,
        flow_id: &str,
        excluded_worker_ids: &[&str],
        excluded_streams: &HashMap<Uuid, Instant>,
    ) -> Option<String> {
        let excluded_worker_ids = excluded_worker_ids
            .iter()
            .map(|worker_id| (*worker_id).to_owned())
            .collect();
        dispatch
            .pick_worker(
                lease,
                &TaskSearch {
                    task_type: &step_task_type(),
                    flow_id,
                    partition_search: None,
                },
                false,
                &excluded_worker_ids,
                excluded_streams,
            )
            .worker
            .map(|worker| worker.app_worker_id.clone())
    }

    fn step_task_type() -> TaskTypeKey {
        TaskTypeKey {
            tenant_id: 7,
            task_queue: String::new(),
            flow_type: "Flow".to_owned(),
            kind: TaskKind::Step,
            name: "WorkStep".to_owned(),
        }
    }

    /// Returns whether `lease` holds a wakeup, consuming it.
    fn has_pending_wakeup(lease: &QueueLease) -> bool {
        lease.wakeup.notified().now_or_never().is_some()
    }

    #[test]
    fn a_stream_idle_before_the_wait_wakes_only_the_oldest_waiter() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let worker = register_busy_stream(&dispatch, "worker");
        let mut older = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut newer = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        assert_eq!(pick(&dispatch, &mut older, "older", &[]), None);
        assert_eq!(pick(&dispatch, &mut newer, "newer", &[]), None);
        // The stream goes idle after the waiter registers but before it awaits its wakeup.
        dispatch.make_idle(&worker);
        assert!(has_pending_wakeup(&older));
        assert!(!has_pending_wakeup(&newer));
        assert_eq!(
            pick(&dispatch, &mut older, "older", &[]).as_deref(),
            Some("worker")
        );
    }

    #[test]
    fn a_waiter_that_ends_after_its_wakeup_passes_it_on() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let worker = register_busy_stream(&dispatch, "worker");
        let mut cancelled = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut waiting = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        assert_eq!(pick(&dispatch, &mut cancelled, "cancelled", &[]), None);
        assert_eq!(pick(&dispatch, &mut waiting, "waiting", &[]), None);
        dispatch.make_idle(&worker);
        assert!(!has_pending_wakeup(&waiting));
        // Cancellation or the end of the search drops the lease before it picks again.
        drop(cancelled);
        assert!(has_pending_wakeup(&waiting));
        assert_eq!(
            pick(&dispatch, &mut waiting, "waiting", &[]).as_deref(),
            Some("worker")
        );
    }

    #[test]
    fn a_woken_waiter_that_takes_its_affine_stream_passes_its_wakeup_on() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let first = register_busy_stream(&dispatch, "first");
        let second = register_busy_stream(&dispatch, "second");
        let mut affine = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut excluding = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        let mut eligible = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 3);
        dispatch
            .inner
            .registry
            .lock()
            .expect("registry lock")
            .queues
            .get_mut(&MatchingQueueKey::new(7, "", "Flow"))
            .expect("queue exists")
            .remember("affine", "second", Duration::from_secs(30));
        assert_eq!(pick(&dispatch, &mut affine, "affine", &[]), None);
        assert_eq!(
            pick(&dispatch, &mut excluding, "excluding", &["first"]),
            None
        );
        assert_eq!(pick(&dispatch, &mut eligible, "eligible", &[]), None);
        dispatch.make_idle(&first);
        dispatch.make_idle(&second);
        assert!(has_pending_wakeup(&affine));
        assert!(has_pending_wakeup(&excluding));
        assert!(!has_pending_wakeup(&eligible));
        // Affinity takes the stream the second wakeup was for, so the first wakeup moves on.
        assert_eq!(
            pick(&dispatch, &mut affine, "affine", &[]).as_deref(),
            Some("second")
        );
        assert!(has_pending_wakeup(&eligible));
        assert_eq!(
            pick(&dispatch, &mut excluding, "excluding", &["first"]),
            None
        );
        assert_eq!(
            pick(&dispatch, &mut eligible, "eligible", &[]).as_deref(),
            Some("first")
        );
    }

    #[test]
    fn a_woken_waiter_whose_backoff_expired_passes_its_wakeup_on() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let backoff_stream = register_busy_stream(&dispatch, "a");
        let woken_stream = register_busy_stream(&dispatch, "b");
        dispatch.make_idle(&backoff_stream);
        let mut older = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut newer = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        let backoff = HashMap::from([(
            backoff_stream.id,
            Instant::now() + Duration::from_secs(3600),
        )]);
        assert_eq!(
            pick_excluding(&dispatch, &mut older, "older", &[], &backoff),
            None
        );
        assert_eq!(pick(&dispatch, &mut newer, "newer", &["a"]), None);
        dispatch.make_idle(&woken_stream);
        assert!(has_pending_wakeup(&older));
        assert!(!has_pending_wakeup(&newer));
        // The backoff ended before the woken dispatch picked, so it takes the other idle stream.
        assert_eq!(
            pick(&dispatch, &mut older, "older", &[]).as_deref(),
            Some("a")
        );
        assert!(has_pending_wakeup(&newer));
        assert_eq!(
            pick(&dispatch, &mut newer, "newer", &["a"]).as_deref(),
            Some("b")
        );
    }

    #[test]
    fn a_woken_waiter_that_takes_nothing_passes_its_wakeup_on() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let worker = register_busy_stream(&dispatch, "worker");
        let mut older = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut newer = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        assert_eq!(pick(&dispatch, &mut older, "older", &[]), None);
        assert_eq!(pick(&dispatch, &mut newer, "newer", &[]), None);
        dispatch.make_idle(&worker);
        assert!(has_pending_wakeup(&older));
        // Search exclusions never grow while waiting; this guards the wakeup if they ever do.
        assert_eq!(pick(&dispatch, &mut older, "older", &["worker"]), None);
        assert!(has_pending_wakeup(&newer));
        assert_eq!(
            pick(&dispatch, &mut newer, "newer", &[]).as_deref(),
            Some("worker")
        );
    }

    #[test]
    fn the_last_stream_disconnect_wakes_every_waiter() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let first = register_busy_stream(&dispatch, "first");
        let second = register_busy_stream(&dispatch, "second");
        let mut older = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut newer = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        assert_eq!(pick(&dispatch, &mut older, "older", &[]), None);
        assert_eq!(pick(&dispatch, &mut newer, "newer", &[]), None);
        dispatch.disconnect(first.id);
        assert!(!has_pending_wakeup(&older));
        assert!(!has_pending_wakeup(&newer));
        // Sticky searches must learn that their queue has no streams left.
        dispatch.disconnect(second.id);
        assert!(has_pending_wakeup(&older));
        assert!(has_pending_wakeup(&newer));
        let mut sticky = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 3);
        let picked = dispatch.pick_worker(
            &mut sticky,
            &TaskSearch {
                task_type: &step_task_type(),
                flow_id: "sticky",
                partition_search: None,
            },
            true,
            &HashSet::new(),
            &HashMap::new(),
        );
        assert!(picked.worker.is_none() && !picked.has_streams);
        // A sticky search on an empty queue returns without registering as a waiter.
        assert!(!sticky.is_waiting);
    }

    fn pick_rpc(dispatch: &WorkerDispatch, lease: &mut QueueLease) -> Option<Arc<WorkerStream>> {
        let task_type = TaskTypeKey {
            tenant_id: 7,
            task_queue: String::new(),
            flow_type: "Flow".to_owned(),
            kind: TaskKind::Rpc,
            name: "getStatus".to_owned(),
        };
        let task = TaskSearch {
            task_type: &task_type,
            flow_id: "rpc",
            partition_search: None,
        };
        dispatch
            .pick_worker(lease, &task, false, &HashSet::new(), &HashMap::new())
            .worker
    }

    /// A legacy stream's Step backoff timer wakes waiters again while its RPC promise is
    /// outstanding; the promise must stay with the first RPC.
    #[test]
    fn a_second_wakeup_never_moves_an_rpc_promise() {
        let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
        let (output, _response) = mpsc::unbounded_channel();
        let (close, _closing) = watch::channel(false);
        let worker = Arc::new(WorkerStream {
            id: Uuid::now_v7(),
            tenant_id: 7,
            queue_keys: vec![MatchingQueueKey::new(7, "", "Flow")],
            task_queue: String::new(),
            backlog_flow_types: vec!["Flow".to_owned()],
            app_worker_id: "worker".to_owned(),
            slot: StreamSlot::Legacy,
            output,
            close,
            state: Mutex::new(WorkerState {
                is_busy: true,
                ..WorkerState::default()
            }),
        });
        {
            let mut registry = dispatch.lock_registry();
            let queue = registry
                .queues
                .entry(MatchingQueueKey::new(7, "", "Flow"))
                .or_insert_with(QueueState::new);
            queue.stream_ids.insert(worker.id);
            queue.users += 1;
            registry.streams.insert(worker.id, worker.clone());
        }
        let mut first = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 1);
        let mut second = QueueLease::new(&dispatch, MatchingQueueKey::new(7, "", "Flow"), 2);
        assert!(pick_rpc(&dispatch, &mut first).is_none());
        assert!(pick_rpc(&dispatch, &mut second).is_none());
        dispatch.make_idle(&worker);
        assert_eq!(dispatch.lock_registry().promised_streams[&worker.id], 1);
        dispatch.end_step_backoff(worker.id);
        assert_eq!(dispatch.lock_registry().promised_streams[&worker.id], 1);
        // The second RPC cannot take the stream; the first one, woken for it, takes it.
        assert!(pick_rpc(&dispatch, &mut second).is_none());
        assert!(pick_rpc(&dispatch, &mut first).is_some());
    }
}
