// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! A SIGKILL during a snapshot upload leaves its checkpoint, and the next start deletes it.

use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use dexzd_protocol::dex::flow_service_client::FlowServiceClient;
use dexzd_protocol::dex::{FlowStatus, GetFlowSummaryRequest};
use s3local_server::SignatureVerification;
use tempfile::TempDir;

use super::harness::{S3Emulator, ServeConfig, ServeProcess, free_loopback_address};
use super::s3_request_gate::{HeldOperation, S3RequestGate};
use super::{
    PRIMARY_BUCKET, PRIMARY_PREFIX, SHUTDOWN_BUDGET, run_greeting_flow, start_greeting_worker,
};

/// Path-style URI path prefix of the snapshot objects, `/<bucket>/<prefix>/snapshot/`.
const SNAPSHOT_PATH_PREFIX: &str = "/dex-serve/cluster-a/snapshot/";
const HELD_UPLOAD_BUDGET: Duration = Duration::from_secs(60);
const SIGKILL: i32 = 9;
const FLOW_ID: &str = "snapshot-kill-flow";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_deletes_the_checkpoint_of_a_snapshot_killed_mid_upload() {
    assert_eq!(
        SNAPSHOT_PATH_PREFIX,
        format!("/{PRIMARY_BUCKET}/{PRIMARY_PREFIX}/snapshot/")
    );
    let primary = S3Emulator::start(PRIMARY_BUCKET, SignatureVerification::Strict).await;
    let gate = S3RequestGate::start(primary.endpoint()).await;
    let endpoint = gate.endpoint();
    let directory = TempDir::new().expect("a temporary test directory can be created");
    let store_directory = directory.path().join("store");
    let unrelated_file = directory.path().join("unrelated");
    std::fs::write(&unrelated_file, b"kept").expect("the unrelated file is written");
    let spawn_process = |name: &str| {
        let address = free_loopback_address();
        let config_path = directory.path().join(format!("{name}.yaml"));
        ServeConfig {
            primary_endpoint: &endpoint,
            hard_delete_endpoint: None,
            listen: address,
            local_directory: &store_directory,
            // The kill leaves the lease held; a short one lets the restart take it soon.
            lease_duration: "5s",
            fail_if_held: false,
            parade_db: None,
        }
        .write_with_snapshot_schedule(&config_path, "1s", "24h");
        ServeProcess::spawn(
            &config_path,
            address,
            directory.path().join(format!("{name}.log")),
        )
    };

    let mut first = spawn_process("first");
    let channel = first.wait_until_serving().await;
    let held_before = gate.held_request_count();
    gate.hold(HeldOperation::PutObjectWithPathPrefix(SNAPSHOT_PATH_PREFIX));
    let worker = start_greeting_worker(channel.clone()).await;
    let run_id = run_greeting_flow(&mut FlowServiceClient::new(channel), FLOW_ID).await;
    gate.wait_for_held_request(
        HeldOperation::PutObjectWithPathPrefix(SNAPSHOT_PATH_PREFIX),
        held_before,
        HELD_UPLOAD_BUDGET,
    )
    .await;
    let checkpoints_directory = store_directory.join("dexzd-snapshot-checkpoints");
    let leftovers = checkpoint_entries(&checkpoints_directory);
    assert_eq!(leftovers.len(), 1, "one held checkpoint: {leftovers:?}");
    assert!(
        leftovers[0].join("checkpoint").join("CURRENT").is_file(),
        "the held upload has its checkpoint"
    );
    let killed = first.kill().await;
    assert_eq!(killed.signal(), Some(SIGKILL), "{}", first.log());
    worker.stop().await;
    assert!(
        leftovers[0].join("checkpoint").join("CURRENT").is_file(),
        "the kill leaves the checkpoint"
    );
    gate.stop_holding();

    let mut second = spawn_process("second");
    let channel = second.wait_until_serving().await;
    assert!(
        !leftovers[0].exists(),
        "the restart deletes {}:\n{}",
        leftovers[0].display(),
        second.log()
    );
    assert_eq!(
        std::fs::read(&unrelated_file).expect("the unrelated file survives"),
        b"kept"
    );
    let summary = FlowServiceClient::new(channel)
        .get_flow_summary(GetFlowSummaryRequest {
            flow_id: FLOW_ID.to_owned(),
            run_id: String::new(),
        })
        .await
        .expect("GetFlowSummary succeeds after the restart")
        .into_inner();
    assert_eq!(summary.flow_status, FlowStatus::Completed as i32);
    assert_eq!(summary.first_run_id, run_id);
    let status = second.terminate(SHUTDOWN_BUDGET).await;
    assert_eq!(status.code(), Some(0), "{}", second.log());
    drop(gate);
    primary.shutdown().await;
}

/// Returns the entries of `checkpoints_directory`.
fn checkpoint_entries(checkpoints_directory: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(checkpoints_directory)
        .unwrap_or_else(|error| panic!("list {}: {error}", checkpoints_directory.display()))
        .map(|entry| {
            entry
                .unwrap_or_else(|error| {
                    panic!(
                        "read an entry of {}: {error}",
                        checkpoints_directory.display()
                    )
                })
                .path()
        })
        .collect()
}
