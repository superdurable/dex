// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! An embedding application's apply reads and writes only its partition's rows.

use dexzd_engine::{CommitError, CommitUrgency, LocalStoreConfig};
use dexzd_keyspace::PartitionId;

use crate::fake_embedding_application::{
    FakeApplicationNode, FakeOperation, fake_application_config, start_fake_application,
};
use crate::harness::TestCluster;

/// Submits `operation` on `name` and asserts that it halts only that record's partition.
async fn assert_halts_only_its_partition(
    node: &FakeApplicationNode,
    operation: FakeOperation,
    name: &str,
) -> PartitionId {
    let (_, ticket) = node
        .submit(operation, name, CommitUrgency::Prompt)
        .expect("the record is submitted");
    let error = ticket.wait().await.expect_err("the frame halts");
    assert!(
        matches!(&error, CommitError::Unavailable { detail } if detail.contains("outside its application rows")),
        "{error:?}"
    );
    assert!(
        node.node.stop_reason().is_none(),
        "only the partition stopped"
    );
    let partition = node.hasher.partition_of(node.routing_hash(name));
    assert!(node.node.halted_partitions().contains(&partition));
    assert_eq!(
        node.counter(name).await,
        0,
        "the halted frame wrote nothing"
    );
    partition
}

/// Returns a name whose records go to a partition other than `excluded`.
fn name_outside(node: &FakeApplicationNode, excluded: &[PartitionId]) -> String {
    (0..256)
        .map(|index| format!("healthy-{index}"))
        .find(|name| !excluded.contains(&node.hasher.partition_of(node.routing_hash(name))))
        .expect("some name selects another partition")
}

#[tokio::test(start_paused = true)]
async fn a_write_to_another_partitions_metadata_halts_only_the_writing_partition() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    let halted = assert_halts_only_its_partition(
        &node,
        FakeOperation::IncrementAndWriteOtherPartitionMeta,
        "metadata-writer",
    )
    .await;
    let target = PartitionId(halted.0 ^ 1);
    let target_name = (0..256)
        .map(|index| format!("target-{index}"))
        .find(|name| node.hasher.partition_of(node.routing_hash(name)) == target)
        .expect("some name selects the targeted partition");
    assert_eq!(
        node.increment(&target_name).await,
        1,
        "the targeted partition keeps applying"
    );
    assert_eq!(node.increment(&name_outside(&node, &[halted])).await, 1);
    node.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_refused_metadata_read_halts_the_partition_even_when_apply_ignores_it() {
    let cluster = TestCluster::new();
    let config = fake_application_config(&cluster, LocalStoreConfig::InMemory);
    let node = start_fake_application(&cluster, &config)
        .await
        .expect("the fake application starts");
    let halted = assert_halts_only_its_partition(
        &node,
        FakeOperation::IncrementAfterIgnoredMetadataRead,
        "metadata-reader",
    )
    .await;
    assert_eq!(node.increment(&name_outside(&node, &[halted])).await, 1);
    assert_eq!(node.live_outcomes(), 0);
    node.node.shutdown().await.expect("lease released");
}
