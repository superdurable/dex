// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Extension records are never acknowledged or published live once the lease ends, and a
//! panicking apply stops only its partition.

use dexzd_engine::{CommitError, CommitUrgency, LocalStoreConfig, NodeStopReason};

use crate::fake_embedding_application::{
    FakeApplicationNode, FakeOperation, fake_application_config, start_fake_application,
    start_fake_application_with_deadline,
};
use crate::harness::TestCluster;

const EXPIRED_LEASE_DETAIL: &str = "lease validity expired before renewal";

/// Awaits `future` while advancing paused time, which a blocked apply lane keeps from advancing.
async fn advancing_paused_time<F: std::future::Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    loop {
        tokio::select! {
            biased;
            output = &mut future => return output,
            () = tokio::task::yield_now() => {
                tokio::time::advance(std::time::Duration::from_millis(50)).await;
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
    node.lease_validity_deadline
        .arm_until(tokio::time::Instant::now().into_std());
    node.sink.gate.open();

    let acknowledged = ticket.wait().await;
    assert!(
        matches!(&acknowledged, Err(CommitError::NodeStopping { detail }) if detail.contains(EXPIRED_LEASE_DETAIL)),
        "{acknowledged:?}"
    );
    let seen = node.sink.seen();
    assert_eq!(
        seen.len(),
        1,
        "the sink saw the frame while the lease was valid"
    );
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

/// A later node of the same process re-arms the shared deadline while an earlier epoch's lane is
/// still in apply. That lane neither publishes nor acknowledges, and its stop spares the later lease.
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
