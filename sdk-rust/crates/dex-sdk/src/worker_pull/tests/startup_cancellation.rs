// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::convert::Infallible;
use std::task::Poll;
use std::time::Duration;

use tonic::codegen::{BoxFuture, Service, http};
use tonic::server::NamedService;

use super::*;
use crate::GrpcCode;

/// Holds every GetServerInfo request open and reports each one it receives.
#[derive(Clone)]
struct StalledServerInfoFlowService {
    server_info_requested: std::sync::mpsc::Sender<()>,
}

impl NamedService for StalledServerInfoFlowService {
    const NAME: &'static str = "dex.FlowService";
}

impl<B> Service<http::Request<B>> for StalledServerInfoFlowService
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
        let server_info_requested = self.server_info_requested.clone();
        Box::pin(async move {
            if request.uri().path() != "/dex.FlowService/GetServerInfo" {
                return Ok(Status::unimplemented("stalled ServerInfo test Server").into_http());
            }
            if let Err(error) = server_info_requested.send(()) {
                eprintln!("report GetServerInfo request: {error}");
            }
            std::future::pending::<Result<Self::Response, Self::Error>>().await
        })
    }
}

#[test]
fn stop_during_server_info_cancels_start() {
    let runtime = tokio::runtime::Runtime::new().expect("test runtime");
    let listener = runtime
        .block_on(TcpListener::bind("127.0.0.1:0"))
        .expect("bind stalled ServerInfo Server");
    let address = listener.local_addr().expect("Server address");
    let (server_info_requested, server_info_received) = std::sync::mpsc::channel();
    let server = runtime.spawn(
        Server::builder()
            .add_service(StalledServerInfoFlowService {
                server_info_requested,
            })
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    let (cache, _directory) = test_cache();
    let registry = Registry::new()
        .register(RegisteredFlow)
        .expect("register Flow");
    let worker = Arc::new(
        Worker::try_new(
            registry,
            cache,
            WorkerOptions::new()
                .server_address(address.to_string())
                .attribute_index_sync_timeout(Duration::from_secs(60)),
        )
        .expect("Worker"),
    );
    let (start_result_sender, start_result) = std::sync::mpsc::channel();
    let start_thread = std::thread::spawn({
        let worker = Arc::clone(&worker);
        move || {
            if let Err(error) = start_result_sender.send(worker.start()) {
                eprintln!("report Worker start result: {error}");
            }
        }
    });
    server_info_received
        .recv_timeout(Duration::from_secs(5))
        .expect("Worker requests ServerInfo");

    worker.stop();
    let error = start_result
        .recv_timeout(Duration::from_secs(3))
        .expect("start returns soon after stop while GetServerInfo is stalled")
        .expect_err("stop during startup fails start");
    let service = error.service_error().expect("service error");
    assert_eq!(service.code(), GrpcCode::Cancelled, "{error}");
    assert!(
        error.to_string().contains("Worker stopped during startup"),
        "{error}"
    );
    assert!(!error.to_string().contains("GetServerInfo"), "{error}");
    start_thread.join().expect("start thread");
    server.abort();
}
