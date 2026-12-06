// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::convert::Infallible;
use std::task::Poll;
use std::time::{Duration, Instant};

use dex_protocol::dex::{ServerInfo, SyncAttributeIndexRequest, SyncAttributeIndexResponse};
use tonic::codegen::{BoxFuture, Service, http};
use tonic::server::{NamedService, UnaryService};

use super::*;
use crate::GrpcCode;

/// Serves GetServerInfo and SyncAttributeIndexes, or holds GetServerInfo open when stalled.
#[derive(Clone)]
struct StartupFlowService {
    is_server_info_stalled: bool,
    server_info_requested: std::sync::mpsc::Sender<()>,
}

impl NamedService for StartupFlowService {
    const NAME: &'static str = "dex.FlowService";
}

impl<B> Service<http::Request<B>> for StartupFlowService
where
    B: tonic::codegen::Body + Send + 'static,
    B::Error: Into<tonic::codegen::StdError> + Send + 'static,
{
    type Response = http::Response<tonic::body::Body>;
    type Error = Infallible;
    type Future = BoxFuture<Self::Response, Self::Error>;

    fn poll_ready(&mut self, _: &mut std::task::Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: http::Request<B>) -> Self::Future {
        let service = self.clone();
        Box::pin(async move {
            match request.uri().path() {
                "/dex.FlowService/GetServerInfo" => {
                    if let Err(error) = service.server_info_requested.send(()) {
                        eprintln!("report GetServerInfo request: {error}");
                    }
                    if service.is_server_info_stalled {
                        std::future::pending::<()>().await;
                    }
                    let mut grpc = tonic::server::Grpc::new(tonic_prost::ProstCodec::default());
                    Ok(grpc.unary(ProtocolFourServerInfo, request).await)
                }
                "/dex.FlowService/SyncAttributeIndexes" => {
                    let mut grpc = tonic::server::Grpc::new(tonic_prost::ProstCodec::default());
                    Ok(grpc.unary(AcceptAttributeIndexes, request).await)
                }
                _ => Ok(Status::unimplemented("startup test Server").into_http()),
            }
        })
    }
}

struct ProtocolFourServerInfo;

impl UnaryService<()> for ProtocolFourServerInfo {
    type Response = ServerInfo;
    type Future = BoxFuture<Response<Self::Response>, Status>;

    fn call(&mut self, _: Request<()>) -> Self::Future {
        Box::pin(async {
            Ok(Response::new(ServerInfo {
                server_version: "startup-test".to_string(),
                minimum_supported_protocol_version: 4,
                current_protocol_version: 4,
                ..ServerInfo::default()
            }))
        })
    }
}

struct AcceptAttributeIndexes;

impl UnaryService<SyncAttributeIndexRequest> for AcceptAttributeIndexes {
    type Response = SyncAttributeIndexResponse;
    type Future = BoxFuture<Response<Self::Response>, Status>;

    fn call(&mut self, _: Request<SyncAttributeIndexRequest>) -> Self::Future {
        Box::pin(async { Ok(Response::new(SyncAttributeIndexResponse::default())) })
    }
}

struct StartupTestServer {
    runtime: tokio::runtime::Runtime,
    address: std::net::SocketAddr,
    server_info_received: std::sync::mpsc::Receiver<()>,
    server: JoinHandle<Result<(), tonic::transport::Error>>,
}

impl StartupTestServer {
    fn start(is_server_info_stalled: bool) -> Self {
        let runtime = tokio::runtime::Runtime::new().expect("test runtime");
        let listener = runtime
            .block_on(TcpListener::bind("127.0.0.1:0"))
            .expect("bind startup test Server");
        let address = listener.local_addr().expect("Server address");
        let (server_info_requested, server_info_received) = std::sync::mpsc::channel();
        let server = runtime.spawn(
            Server::builder()
                .add_service(StartupFlowService {
                    is_server_info_stalled,
                    server_info_requested,
                })
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        Self {
            runtime,
            address,
            server_info_received,
            server,
        }
    }

    /// Returns the Worker and the cache directory, which must outlive it.
    fn worker(&self) -> (Arc<Worker>, tempfile::TempDir) {
        let (cache, directory) = test_cache();
        let registry = Registry::new()
            .register(RegisteredFlow)
            .expect("register Flow");
        let worker = Worker::try_new(
            registry,
            cache,
            WorkerOptions::new()
                .server_address(self.address.to_string())
                .attribute_index_sync_timeout(Duration::from_secs(60)),
        )
        .expect("Worker");
        (Arc::new(worker), directory)
    }

    fn stop(self) {
        self.server.abort();
        self.runtime.shutdown_background();
    }
}

fn spawn_with_result<T: Send + 'static>(
    call: impl FnOnce() -> T + Send + 'static,
) -> (std::thread::JoinHandle<()>, std::sync::mpsc::Receiver<T>) {
    let (result_sender, result) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        if let Err(error) = result_sender.send(call()) {
            eprintln!("report test thread result: {error}");
        }
    });
    (thread, result)
}

fn remaining_until(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

#[test]
fn stop_during_server_info_cancels_start() {
    let server = StartupTestServer::start(true);
    let (worker, _directory) = server.worker();
    let (start_thread, start_result) = spawn_with_result({
        let worker = Arc::clone(&worker);
        move || worker.start()
    });
    server
        .server_info_received
        .recv_timeout(Duration::from_secs(5))
        .expect("Worker requests ServerInfo");
    let second = worker.start().expect_err("a Worker starts only once");
    assert!(
        second.to_string().contains("only be started once"),
        "{second}"
    );
    let registration = server.runtime.block_on(async {
        tokio::time::timeout(Duration::from_millis(100), worker.wait_pull_registered()).await
    });
    assert!(
        registration.is_err(),
        "a rejected second start must not settle registration: {registration:?}"
    );

    let deadline = Instant::now() + Duration::from_secs(3);
    let (stop_thread, stop_result) = spawn_with_result({
        let worker = Arc::clone(&worker);
        move || worker.stop()
    });
    stop_result
        .recv_timeout(remaining_until(deadline))
        .expect("stop returns within the deadline");
    let error = start_result
        .recv_timeout(remaining_until(deadline))
        .expect("start returns within the stop deadline while GetServerInfo is stalled")
        .expect_err("stop during startup fails start");
    let service = error.service_error().expect("service error");
    assert_eq!(service.code(), GrpcCode::Cancelled, "{error}");
    assert!(
        error.to_string().contains("Worker stopped during startup"),
        "{error}"
    );
    assert!(!error.to_string().contains("GetServerInfo"), "{error}");
    stop_thread.join().expect("stop thread");
    start_thread.join().expect("start thread");
    server.stop();
}

#[test]
fn stop_before_start_keeps_ok_result_and_single_start() {
    let server = StartupTestServer::start(false);
    let (worker, _directory) = server.worker();
    worker.stop();
    let (start_thread, start_result) = spawn_with_result({
        let worker = Arc::clone(&worker);
        move || worker.start()
    });
    start_result
        .recv_timeout(Duration::from_secs(10))
        .expect("start returns after an earlier stop")
        .expect("stop before start keeps the Ok result");
    server
        .server_info_received
        .try_recv()
        .expect("start still negotiates after an earlier stop");
    let second = worker.start().expect_err("a Worker starts only once");
    assert!(
        second.to_string().contains("only be started once"),
        "{second}"
    );
    start_thread.join().expect("start thread");
    server.stop();
}
