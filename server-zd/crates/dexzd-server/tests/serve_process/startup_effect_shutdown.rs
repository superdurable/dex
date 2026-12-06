// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! A termination signal during startup stops within the shutdown budget while startup effect work stalls.

use std::time::Duration;

use dexzd_protocol::dex::flow_service_client::FlowServiceClient;
use dexzd_protocol::dex::{
    AttributeWrite, FlowConfig, FlowStartOptions, StartFlowRequest, StartFlowResponse, WorkerTarget,
};
use s3local_server::SignatureVerification;
use tempfile::TempDir;
use tokio::time::Instant;

use super::harness::{S3Emulator, ServeConfig, ServeProcess, free_loopback_address};
use super::{FLOW_TYPE, HARD_DELETE_BUCKET, PRIMARY_BUCKET, SEARCH_BUDGET, string_value};

/// A killed holder's lease expires soon, so the restarted process takes it within the test.
const LEASE_DURATION: &str = "3s";
/// The process records a hard-delete upload as pending before its PUT, which then hangs.
const UPLOAD_RECORD_WINDOW: Duration = Duration::from_secs(2);
/// Longer than the 30-second object storage request timeout, so the delete never finishes first.
const STALLED_REQUEST_MILLISECONDS: u64 = 120_000;
/// Lets the restarted process reach the stalled delete of the orphan upload.
const REBUILD_STALL_WINDOW: Duration = Duration::from_secs(3);
/// What a termination signal during startup must stay within.
const STARTUP_SHUTDOWN_BUDGET: Duration = Duration::from_millis(14_500);
const RECOVERY_LOG_TEXT: &str = "engine node recovering";
const REBUILT_LOG_TEXT: &str = "rebuilt partition effects";

/// SIGTERM while startup deletes an orphan hard-delete upload exits in time and releases the lease.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sigterm_during_a_stalled_orphan_upload_delete_exits_within_the_budget() {
    let primary = S3Emulator::start(PRIMARY_BUCKET, SignatureVerification::Strict).await;
    let hard_delete = S3Emulator::start(HARD_DELETE_BUCKET, SignatureVerification::Off).await;
    let primary_endpoint = primary.endpoint();
    let hard_delete_endpoint = hard_delete.endpoint();
    let directory = TempDir::new().expect("a temporary test directory can be created");
    let address = free_loopback_address();
    let config_path = directory.path().join("serve.yaml");
    ServeConfig {
        primary_endpoint: &primary_endpoint,
        hard_delete_endpoint: Some(&hard_delete_endpoint),
        listen: address,
        local_directory: &directory.path().join("store"),
        lease_duration: LEASE_DURATION,
        fail_if_held: false,
        parade_db: None,
    }
    .write(&config_path);
    let mut crashed =
        ServeProcess::spawn(&config_path, address, directory.path().join("crashed.log"));
    let channel = crashed.wait_until_serving().await;
    hard_delete
        .set_fault_rules(&stalled_request_rule("PutObject"))
        .await;
    let starting = tokio::spawn(start_flow_with_hard_delete_attribute(channel));
    tokio::time::sleep(UPLOAD_RECORD_WINDOW).await;
    if starting.is_finished() {
        let answer = starting.await.expect("the start task does not panic");
        panic!(
            "the start must wait for its stalled hard-delete upload; it answered {answer:?}:\n{}",
            crashed.log()
        );
    }
    crashed.kill().await;
    starting.abort();
    // The orphan's delete stalls in the restarted process's partition rebuild.
    hard_delete
        .set_fault_rules(&stalled_request_rule("DeleteObjects"))
        .await;

    let mut restarted = ServeProcess::spawn(
        &config_path,
        address,
        directory.path().join("restarted.log"),
    );
    restarted
        .wait_for_log_line(RECOVERY_LOG_TEXT, SEARCH_BUDGET)
        .await;
    tokio::time::sleep(REBUILD_STALL_WINDOW).await;
    assert!(
        !restarted.has_exited() && !restarted.log().contains(REBUILT_LOG_TEXT),
        "the restarted process must stall in its partition rebuild:\n{}",
        restarted.log()
    );
    let signalled_at = Instant::now();
    let status = restarted.terminate(STARTUP_SHUTDOWN_BUDGET).await;
    let stopped_after = signalled_at.elapsed();
    let log = restarted.log();
    assert!(
        status.code() == Some(0)
            && stopped_after < STARTUP_SHUTDOWN_BUDGET
            && log.contains("termination signal during startup; startup cancelled")
            && log.contains("released the node lease after an unfinished start")
            && !log.contains(REBUILT_LOG_TEXT),
        "SIGTERM during the stalled rebuild must exit 0 within {STARTUP_SHUTDOWN_BUDGET:?} and \
         release the lease; it exited with {status} after {stopped_after:?}:\n{log}"
    );
    hard_delete.clear_fault_rules().await;
    primary.shutdown().await;
    hard_delete.shutdown().await;
}

fn stalled_request_rule(operation: &str) -> String {
    format!(
        r#"[{{"operation":"{operation}","action":{{"type":"delay","milliseconds":{STALLED_REQUEST_MILLISECONDS}}}}}]"#
    )
}

/// Starts a Flow whose start writes a hard-delete Attribute; the test kills the process before it answers.
async fn start_flow_with_hard_delete_attribute(
    channel: tonic::transport::Channel,
) -> Result<tonic::Response<StartFlowResponse>, tonic::Status> {
    let request = StartFlowRequest {
        flow_id: "orphan-upload-flow".to_owned(),
        flow_type: FLOW_TYPE.to_owned(),
        start_step_type: "GreetStep".to_owned(),
        step_input: Some(string_value("orphan")),
        flow_start_options: Some(FlowStartOptions {
            attributes: vec![AttributeWrite {
                key: "secret".to_owned(),
                value: Some(string_value("classified")),
                is_hard_delete_on_null: true,
                ..AttributeWrite::default()
            }],
            flow_config_override: Some(FlowConfig {
                worker_target: Some(WorkerTarget {
                    is_pull_mode: true,
                    ..WorkerTarget::default()
                }),
                ..FlowConfig::default()
            }),
            ..FlowStartOptions::default()
        }),
        request_id: "orphan-upload-flow-start".to_owned(),
        ..StartFlowRequest::default()
    };
    FlowServiceClient::new(channel).start_flow(request).await
}
