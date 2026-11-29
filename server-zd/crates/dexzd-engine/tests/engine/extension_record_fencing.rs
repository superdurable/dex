// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Extension records are never acknowledged or published live once the lease ends, and a
//! panicking apply stops only its partition.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Wake, Waker};
use std::time::Duration;

use dexzd_engine::{CommitError, CommitUrgency, LocalStoreConfig, NodeStopReason};

use crate::fake_embedding_application::{
    FakeApplicationNode, FakeOperation, fake_application_config, start_fake_application,
    start_fake_application_with_deadline,
};
use crate::harness::TestCluster;

const EXPIRED_LEASE_DETAIL: &str = "lease validity expired before renewal";

/// Awaits `future` while advancing paused time, which a blocked apply lane keeps from advancing.
async fn advancing_paused_time<F: Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    loop {
        tokio::select! {
            biased;
            output = &mut future => return output,
            () = tokio::task::yield_now() => {
                tokio::time::advance(Duration::from_millis(50)).await;
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_frame_published_after_the_lease_deadline_is_not_acknowledged() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    // Failing renewals cannot re-arm the deadline that the test moves.
    cluster.faults.fail_puts_under("lease/");
    let (stamp, ticket) = node
        .submit(
            FakeOperation::IncrementWithGatedSink,
            "late",
            CommitUrgency::Prompt,
        )
        .expect("submit succeeds while the lease is valid");
    node.sink.gate.wait_until_entered().await;
    assert!(
        node.lease_validity_deadline
            .is_valid_at(tokio::time::Instant::now().into_std()),
        "the sink call began while the lease was valid"
    );
    assert_eq!(
        node.counter("late").await,
        1,
        "the frame is committed while the sink runs"
    );
    node.lease_validity_deadline
        .arm_until(tokio::time::Instant::now().into_std());
    node.sink.gate.open();

    let acknowledged = ticket.wait().await;
    assert!(
        matches!(&acknowledged, Err(CommitError::NodeStopping { detail }) if detail.contains(EXPIRED_LEASE_DETAIL)),
        "the ticket checks the lease after the sink returns: {acknowledged:?}"
    );
    let seen = node.sink.seen();
    assert_eq!(seen.len(), 1, "the sink call finished");
    assert_eq!(seen[0].command_id, stamp.command_id);
    assert!(matches!(
        node.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { detail } if detail == EXPIRED_LEASE_DETAIL
    ));
    cluster.faults.clear();
    node.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_frame_written_after_the_lease_is_lost_reaches_no_sink_and_no_submitter() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    cluster.faults.fail_puts_under("lease/");
    let (_, ticket) = node
        .submit(FakeOperation::GatedIncrement, "lost", CommitUrgency::Prompt)
        .expect("submit succeeds while the lease is valid");
    node.applier.gate.wait_until_entered().await;
    // As a renewal failure does before it publishes the loss.
    node.lease_validity_deadline.revoke();
    node.applier.gate.open();

    let acknowledged = ticket.wait().await;
    assert!(
        matches!(&acknowledged, Err(CommitError::NodeStopping { .. })),
        "{acknowledged:?}"
    );
    assert!(matches!(
        node.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));
    assert!(
        node.sink.seen().is_empty(),
        "a stopping node publishes no live frame"
    );
    assert_eq!(
        node.counter("lost").await,
        1,
        "the frame is written; only its publication is withheld"
    );
    cluster.faults.clear();
    node.node.shutdown().await.expect("lease released");
}

/// A later node re-arms the shared deadline while an earlier epoch's lane is still in apply.
///
/// That lane neither publishes nor acknowledges, and its stop spares the later lease.
#[tokio::test(start_paused = true)]
async fn a_later_lease_acquisition_never_authorizes_an_earlier_epochs_lane() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let earlier = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    let deadline = earlier.lease_validity_deadline.clone();
    let (_, ticket) = earlier
        .submit(
            FakeOperation::GatedIncrement,
            "stale",
            CommitUrgency::Prompt,
        )
        .expect("submit succeeds while the lease is valid");
    earlier.applier.gate.wait_until_entered().await;
    let FakeApplicationNode {
        node: earlier_node,
        applier: earlier_applier,
        sink: earlier_sink,
        ..
    } = earlier;
    // Dropped unreleased, as after a crash: the lease expires on its own.
    drop(earlier_node);

    let later = advancing_paused_time(start_fake_application_with_deadline(
        &cluster, &config, deadline,
    ))
    .await
    .expect("the later node starts once the earlier lease expires");
    assert_eq!(
        advancing_paused_time(later.counter("stale")).await,
        1,
        "the later node replays it"
    );
    earlier_applier.gate.open();
    let acknowledged = ticket.wait().await;
    assert!(
        matches!(&acknowledged, Err(CommitError::NodeStopping { .. })),
        "{acknowledged:?}"
    );
    assert!(
        earlier_sink.seen().is_empty(),
        "the earlier epoch publishes no live frame"
    );
    assert_eq!(later.node.stop_reason(), None);
    assert_eq!(
        later.increment("after").await,
        1,
        "the later node keeps serving"
    );
    later.node.shutdown().await.expect("lease released");
}

/// A waker that runs its callback on the thread that resolves the ticket.
struct CallbackWaker<F>(F);

impl<F: Fn() + Send + Sync + 'static> Wake for CallbackWaker<F> {
    fn wake(self: Arc<Self>) {
        (self.0)();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        (self.0)();
    }
}

/// Polls `future` once with a waker that runs `on_wake`, so resolving it runs `on_wake`.
fn register_wake_callback<F: Future>(
    future: Pin<&mut F>,
    on_wake: impl Fn() + Send + Sync + 'static,
) {
    let waker = Waker::from(Arc::new(CallbackWaker(on_wake)));
    assert!(
        future.poll(&mut Context::from_waker(&waker)).is_pending(),
        "the ticket waits for its frame"
    );
}

#[tokio::test(start_paused = true)]
async fn a_lease_lost_while_one_ticket_resolves_fails_the_rest_of_its_frame() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    cluster.faults.fail_puts_under("lease/");
    let (_, first) = node
        .submit(FakeOperation::Increment, "pair", CommitUrgency::Batched)
        .expect("submit succeeds while the lease is valid");
    let (_, second) = node
        .submit(FakeOperation::Increment, "pair", CommitUrgency::Prompt)
        .expect("submit succeeds while the lease is valid");
    let mut first = Box::pin(first.wait());
    let deadline = node.lease_validity_deadline.clone();
    register_wake_callback(first.as_mut(), move || deadline.revoke());

    let second = second.wait().await;
    assert!(
        matches!(&second, Err(CommitError::NodeStopping { .. })),
        "{second:?}"
    );
    assert!(first.await.is_ok(), "it resolved before the revocation");
    assert!(matches!(
        node.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));
    assert_eq!(node.sink.seen().len(), 2, "the sink saw the frame first");
    cluster.faults.clear();
    node.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn shutdown_stays_within_its_budget_while_a_tickets_waker_blocks() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    let (_, ticket) = node
        .submit(FakeOperation::Increment, "blocked", CommitUrgency::Prompt)
        .expect("the record is submitted");
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let has_entered = Arc::new(AtomicBool::new(false));
    let mut ticket = Box::pin(ticket.wait());
    {
        let release = release.clone();
        let has_entered = has_entered.clone();
        register_wake_callback(ticket.as_mut(), move || {
            has_entered.store(true, Ordering::SeqCst);
            let (is_released, released) = &*release;
            let is_released = is_released.lock().expect("release lock");
            drop(
                released
                    .wait_while(is_released, |is_released| !*is_released)
                    .expect("release lock"),
            );
        });
    }
    while !has_entered.load(Ordering::SeqCst) {
        tokio::task::yield_now().await;
    }
    // Releases the waker only if shutdown waits for it, so the test ends either way.
    let has_watchdog_released = Arc::new(AtomicBool::new(false));
    {
        let release = release.clone();
        let has_watchdog_released = has_watchdog_released.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(20));
            has_watchdog_released.store(true, Ordering::SeqCst);
            release_waker(&release);
        });
    }

    let shutdown_started = tokio::time::Instant::now();
    let released = advancing_paused_time(node.node.shutdown()).await;
    assert!(
        !has_watchdog_released.load(Ordering::SeqCst),
        "shutdown waited for the blocked waker"
    );
    assert!(shutdown_started.elapsed() <= dexzd_engine::EngineNode::SHUTDOWN_BUDGET);
    released.expect("lease released");
    release_waker(&release);
}

fn release_waker(release: &(Mutex<bool>, Condvar)) {
    *release.0.lock().expect("release lock") = true;
    release.1.notify_all();
}

#[tokio::test]
async fn shutdown_lets_a_written_frame_finish_publishing() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    let (_, ticket) = node
        .submit(
            FakeOperation::IncrementWithGatedSink,
            "draining",
            CommitUrgency::Prompt,
        )
        .expect("the record is submitted");
    node.sink.gate.wait_until_entered().await;
    let sink = node.sink.clone();
    let shutdown = tokio::spawn(node.node.shutdown());
    tokio::time::sleep(Duration::from_millis(200)).await;
    sink.gate.open();
    let acknowledged = ticket.wait().await;
    assert!(acknowledged.is_ok(), "{acknowledged:?}");
    shutdown
        .await
        .expect("the shutdown task ends")
        .expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_panicking_apply_halts_only_its_partition() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    let (_, ticket) = node
        .submit(FakeOperation::Panic, "panicking", CommitUrgency::Prompt)
        .expect("the record is submitted");
    let error = ticket.wait().await.expect_err("the panicking frame fails");
    assert!(
        matches!(&error, CommitError::Unavailable { detail } if detail.contains("panicked")),
        "{error:?}"
    );
    assert!(
        node.node.stop_reason().is_none(),
        "only the partition stopped"
    );
    let halted_partition = node.hasher.partition_of(node.routing_hash("panicking"));
    assert_eq!(node.node.halted_partitions(), vec![halted_partition]);
    let other_name = (0..64)
        .map(|index| format!("healthy-{index}"))
        .find(|name| node.hasher.partition_of(node.routing_hash(name)) != halted_partition)
        .expect("some name selects another partition");
    assert_eq!(node.increment(&other_name).await, 1);
    assert_eq!(node.live_outcomes(), 0);
    node.node.shutdown().await.expect("lease released");
}
