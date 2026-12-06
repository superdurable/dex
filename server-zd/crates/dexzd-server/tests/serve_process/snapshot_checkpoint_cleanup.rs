// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! A SIGKILL during a snapshot upload leaves its checkpoint, and the next start deletes it.

use std::path::{Path, PathBuf};
use std::time::Duration;

use dexzd_protocol::dex::flow_service_client::FlowServiceClient;
use dexzd_protocol::dex::{FlowStatus, GetFlowSummaryRequest};
use s3local_server::SignatureVerification;
use tempfile::TempDir;

use super::harness::{S3Emulator, ServeConfig, ServeProcess, free_loopback_address};
use super::{
    PRIMARY_BUCKET, PRIMARY_PREFIX, SHUTDOWN_BUDGET, run_greeting_flow, start_greeting_worker,
};

/// Holds every snapshot upload for longer than the test runs.
const HELD_UPLOAD_MILLISECONDS: u64 = 600_000;
/// A held upload keeps its checkpoint this long; an unheld one of this small store ends sooner.
const HELD_CHECKPOINT_PROOF: Duration = Duration::from_secs(2);
const CHECKPOINT_BUDGET: Duration = Duration::from_secs(60);
const FLOW_ID: &str = "snapshot-kill-flow";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_deletes_the_checkpoint_of_a_snapshot_killed_mid_upload() {
    let primary = S3Emulator::start(PRIMARY_BUCKET, SignatureVerification::Strict).await;
    let endpoint = primary.endpoint();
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
    primary
        .set_fault_rules(&format!(
            r#"[{{"operation":"PutObject","key_prefix":"{PRIMARY_PREFIX}/snapshot/","action":{{"type":"delay","milliseconds":{HELD_UPLOAD_MILLISECONDS}}}}}]"#
        ))
        .await;
    let worker = start_greeting_worker(channel.clone()).await;
    let run_id = run_greeting_flow(&mut FlowServiceClient::new(channel), FLOW_ID).await;
    let owned_directory = directory.path().join("store.snapshot-tmp");
    let leftover = wait_for_held_checkpoint(&owned_directory, &first).await;
    let killed = first.kill().await;
    assert!(!killed.success(), "SIGKILL stops the first process");
    worker.stop().await;
    assert!(
        leftover.join("checkpoint").join("CURRENT").is_file(),
        "the kill leaves the checkpoint"
    );
    primary.clear_fault_rules().await;

    let mut second = spawn_process("second");
    let channel = second.wait_until_serving().await;
    assert!(
        !leftover.exists(),
        "the restart deletes {}:\n{}",
        leftover.display(),
        second.log()
    );
    assert!(owned_directory.join("dexzd-snapshot-owner").is_file());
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
    primary.shutdown().await;
}

/// Returns a checkpoint directory in `owned_directory` that outlives [`HELD_CHECKPOINT_PROOF`].
async fn wait_for_held_checkpoint(owned_directory: &Path, process: &ServeProcess) -> PathBuf {
    let deadline = tokio::time::Instant::now() + CHECKPOINT_BUDGET;
    loop {
        if let Some(checkpoint) = find_checkpoint(owned_directory) {
            tokio::time::sleep(HELD_CHECKPOINT_PROOF).await;
            if checkpoint.join("checkpoint").join("CURRENT").is_file() {
                return checkpoint;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no snapshot checkpoint was held in {}:\n{}",
            owned_directory.display(),
            process.log()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Returns a directory in `owned_directory` whose checkpoint is complete.
fn find_checkpoint(owned_directory: &Path) -> Option<PathBuf> {
    std::fs::read_dir(owned_directory)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|path| path.join("checkpoint").join("CURRENT").is_file())
}
