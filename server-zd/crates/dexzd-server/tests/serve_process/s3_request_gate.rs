// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! An S3 proxy that holds chosen requests without an answer, so tests can act while they wait.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Method, Request, Response};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::{JoinHandle, JoinSet};

/// An S3 request that the gate holds without an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HeldOperation {
    PutObject,
    DeleteObjects,
    /// A PUT whose path-style URI path, `/<bucket>/<key>`, starts with the given text.
    PutObjectWithPathPrefix(&'static str),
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
            Self::PutObjectWithPathPrefix(prefix) => {
                request.method() == Method::PUT && request.uri().path().starts_with(prefix)
            }
        }
    }
}

/// Forwards S3 requests to an emulator and holds every request of the chosen operation.
pub(crate) struct S3RequestGate {
    address: SocketAddr,
    forwarder: Arc<GateForwarder>,
    accepting: JoinHandle<()>,
}

impl S3RequestGate {
    pub(crate) async fn start(upstream_endpoint: String) -> Self {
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

    pub(crate) fn endpoint(&self) -> String {
        format!("http://{}", self.address)
    }

    /// Holds every later request of `operation` and forwards the others.
    pub(crate) fn hold(&self, operation: HeldOperation) {
        *self
            .forwarder
            .held_operation
            .lock()
            .expect("the held operation lock is not poisoned") = Some(operation);
    }

    /// Forwards every later request; requests held before stay held.
    pub(crate) fn stop_holding(&self) {
        *self
            .forwarder
            .held_operation
            .lock()
            .expect("the held operation lock is not poisoned") = None;
    }

    /// Returns how many requests the gate has held so far.
    pub(crate) fn held_request_count(&self) -> usize {
        *self.forwarder.held_requests.borrow()
    }

    /// Waits until the gate holds more than `held_before` requests; the new one is of `operation`.
    pub(crate) async fn wait_for_held_request(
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
