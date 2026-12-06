// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! A termination signal during startup stops within the shutdown budget while startup effect work stalls.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dexzd_protocol::dex::flow_service_client::FlowServiceClient;
use dexzd_protocol::dex::{
    AttributeWrite, FlowConfig, FlowStartOptions, StartFlowRequest, StartFlowResponse, WorkerTarget,
};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Method, Request, Response};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::{TokioExecutor, TokioIo};
use s3local_server::SignatureVerification;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::Instant;

use super::harness::{S3Emulator, ServeConfig, ServeProcess, free_loopback_address};
use super::robustness::inspection::ObjectStoreInspector;
use super::{FLOW_TYPE, HARD_DELETE_BUCKET, PRIMARY_BUCKET, SEARCH_BUDGET, string_value};

/// A killed holder's lease expires soon, so the restarted process takes it within the test.
const LEASE_DURATION: &str = "3s";
/// What a termination signal during startup must stay within.
const STARTUP_SHUTDOWN_BUDGET: Duration = Duration::from_millis(14_500);
/// The expiry that a released lease records.
const RELEASED_LEASE_EXPIRY_UNIX_MICROS: i64 = i64::MIN;
const REBUILT_LOG_TEXT: &str = "rebuilt partition effects";
const ABANDONED_STEP_LOG_TEXT: &str = "did not finish within its budget";

/// SIGTERM while startup deletes an orphan hard-delete upload exits in time and releases the lease.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sigterm_during_a_stalled_orphan_upload_delete_exits_within_the_budget() {
    let primary = S3Emulator::start(PRIMARY_BUCKET, SignatureVerification::Strict).await;
    let hard_delete = S3Emulator::start(HARD_DELETE_BUCKET, SignatureVerification::Off).await;
    let primary_endpoint = primary.endpoint();
    let hard_delete_gate = S3RequestGate::start(hard_delete.endpoint()).await;
    let hard_delete_endpoint = hard_delete_gate.endpoint();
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
    // The process records a pending hard-delete upload before its PUT, which the gate holds.
    hard_delete_gate.hold(HeldOperation::PutObject);
    let held_before = hard_delete_gate.held_request_count();
    let starting = tokio::spawn(start_flow_with_hard_delete_attribute(channel));
    hard_delete_gate
        .wait_for_held_request(HeldOperation::PutObject, held_before, SEARCH_BUDGET)
        .await;
    let inspector = ObjectStoreInspector::connect(&primary_endpoint).await;
    let crashed_lease = inspector.node_lease().await;
    crashed.kill().await;
    starting.abort();

    // The orphan's delete stalls in the restarted process's partition rebuild.
    hard_delete_gate.hold(HeldOperation::DeleteObjects);
    let held_before = hard_delete_gate.held_request_count();
    let mut restarted = ServeProcess::spawn(
        &config_path,
        address,
        directory.path().join("restarted.log"),
    );
    hard_delete_gate
        .wait_for_held_request(HeldOperation::DeleteObjects, held_before, SEARCH_BUDGET)
        .await;
    let taken = inspector.node_lease().await;
    assert!(
        !restarted.has_exited()
            && taken.holder_process_id != crashed_lease.holder_process_id
            && taken.expires_at_unix_micros != RELEASED_LEASE_EXPIRY_UNIX_MICROS,
        "the restarted process must hold the lease while its rebuild stalls: took {taken:?} \
         after {crashed_lease:?}\n{}",
        restarted.log()
    );
    let signalled_at = Instant::now();
    let status = restarted.terminate(STARTUP_SHUTDOWN_BUDGET).await;
    let stopped_after = signalled_at.elapsed();
    let released = inspector.node_lease().await;
    let log = restarted.log();
    assert!(
        released.holder_process_id == taken.holder_process_id
            && released.epoch == taken.epoch
            && released.expires_at_unix_micros == RELEASED_LEASE_EXPIRY_UNIX_MICROS,
        "the stopped process must release the lease it took: took {taken:?}, left {released:?}"
    );
    // The rebuild stops on cancellation, so no teardown step is abandoned at its budget.
    assert!(
        status.code() == Some(0)
            && stopped_after < STARTUP_SHUTDOWN_BUDGET
            && log.contains("termination signal during startup; startup cancelled")
            && !log.contains(REBUILT_LOG_TEXT)
            && !log.contains(ABANDONED_STEP_LOG_TEXT),
        "SIGTERM during the stalled rebuild must exit 0 within {STARTUP_SHUTDOWN_BUDGET:?}; it \
         exited with {status} after {stopped_after:?}:\n{log}"
    );

    // The cancelled delete kept its pending upload record, so the next start deletes it again.
    let held_before = hard_delete_gate.held_request_count();
    let mut retried =
        ServeProcess::spawn(&config_path, address, directory.path().join("retried.log"));
    hard_delete_gate
        .wait_for_held_request(HeldOperation::DeleteObjects, held_before, SEARCH_BUDGET)
        .await;
    retried.kill().await;
    drop(hard_delete_gate);
    primary.shutdown().await;
    hard_delete.shutdown().await;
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

/// An S3 request that the gate holds without an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HeldOperation {
    PutObject,
    DeleteObjects,
}

impl HeldOperation {
    fn matches(self, request: &Request<Incoming>) -> bool {
        match self {
            Self::PutObject => request.method() == Method::PUT,
            Self::DeleteObjects => {
                request.method() == Method::POST
                    && request
                        .uri()
                        .query()
                        .is_some_and(|query| query.split('&').any(|pair| pair == "delete"))
            }
        }
    }
}

/// Forwards S3 requests to an emulator and holds every request of the chosen operation.
struct S3RequestGate {
    address: SocketAddr,
    forwarder: Arc<GateForwarder>,
    accepting: JoinHandle<()>,
}

impl S3RequestGate {
    async fn start(upstream_endpoint: String) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("the gate binds a loopback port");
        let address = listener
            .local_addr()
            .expect("the gate listener has an address");
        let forwarder = Arc::new(GateForwarder {
            upstream_endpoint,
            client: Client::builder(TokioExecutor::new()).build_http(),
            held_operation: Mutex::new(None),
            held_requests: watch::Sender::new(0),
        });
        let accepting = tokio::spawn(accept_gate_connections(listener, forwarder.clone()));
        Self {
            address,
            forwarder,
            accepting,
        }
    }

    fn endpoint(&self) -> String {
        format!("http://{}", self.address)
    }

    /// Holds every later request of `operation` and forwards the others.
    fn hold(&self, operation: HeldOperation) {
        *self
            .forwarder
            .held_operation
            .lock()
            .expect("the held operation lock is not poisoned") = Some(operation);
    }

    /// Returns how many requests the gate has held so far.
    fn held_request_count(&self) -> usize {
        *self.forwarder.held_requests.borrow()
    }

    /// Waits until the gate holds more than `held_before` requests; the new one is of `operation`.
    async fn wait_for_held_request(
        &self,
        operation: HeldOperation,
        held_before: usize,
        budget: Duration,
    ) {
        let mut held_requests = self.forwarder.held_requests.subscribe();
        tokio::time::timeout(budget, held_requests.wait_for(|count| *count > held_before))
            .await
            .unwrap_or_else(|_| panic!("no {operation:?} request reached the gate in {budget:?}"))
            .expect("the gate keeps its held request count");
    }
}

impl Drop for S3RequestGate {
    fn drop(&mut self) {
        self.accepting.abort();
    }
}

struct GateForwarder {
    upstream_endpoint: String,
    client: Client<HttpConnector, Incoming>,
    held_operation: Mutex<Option<HeldOperation>>,
    held_requests: watch::Sender<usize>,
}

impl GateForwarder {
    async fn forward(
        &self,
        mut request: Request<Incoming>,
    ) -> Result<Response<Incoming>, hyper_util::client::legacy::Error> {
        let held_operation = *self
            .held_operation
            .lock()
            .expect("the held operation lock is not poisoned");
        if held_operation.is_some_and(|operation| operation.matches(&request)) {
            self.held_requests.send_modify(|count| *count += 1);
            return std::future::pending().await;
        }
        let path_and_query = request
            .uri()
            .path_and_query()
            .map_or("/", |path_and_query| path_and_query.as_str());
        *request.uri_mut() = format!("{}{path_and_query}", self.upstream_endpoint)
            .parse()
            .expect("the emulator endpoint and the request path form a URI");
        self.client.request(request).await
    }
}

/// Serves gate connections until the gate drops; dropping the set ends held requests too.
async fn accept_gate_connections(listener: TcpListener, forwarder: Arc<GateForwarder>) {
    let mut connections = JoinSet::new();
    loop {
        let (stream, _) = listener
            .accept()
            .await
            .expect("the gate accepts connections");
        let forwarder = forwarder.clone();
        connections.spawn(async move {
            let service = service_fn(move |request| {
                let forwarder = forwarder.clone();
                async move { forwarder.forward(request).await }
            });
            let served = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await;
            // A process that the test kills drops its connections mid-request.
            if let Err(error) = served {
                tracing::debug!(%error, "a gate connection ended with an error");
            }
        });
    }
}
