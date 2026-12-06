// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! One gRPC server instance on the listener that the process keeps across serving periods.

use std::convert::Infallible;
use std::io::IoSlice;
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use dexzd_api::{
    ActiveNodeAdministration, DexAdminService, DexFlowService, HealthStatus,
    PublicApiAuthenticator, RequestMetricsLayer,
};
use dexzd_cluster_metadata::LeaseValidityDeadline;
use dexzd_protocol::dex::flow_service_server::FlowServiceServer;
use dexzd_protocol::dex::worker_task_service_server::WorkerTaskServiceServer;
use dexzd_worker_dispatch::WorkerTaskService;
use http_body_util::BodyExt;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};
use tokio_util::task::TaskTracker;
use tonic::Status;
use tonic::body::Body;
use tonic::codegen::{BoxFuture, Service, http};
use tonic::server::NamedService;
use tonic::transport::server::{Connected, TcpConnectInfo};

use super::{client_deadline, public_api_authentication};

/// gRPC keepalive, equal to the Go Server's.
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(20);
const KEEPALIVE_TIMEOUT: Duration = Duration::from_secs(10);
/// Lets the step down handler write its answer before GOAWAY reaches that connection.
const ANSWER_TRANSPORT_GRACE: Duration = Duration::from_millis(250);
/// The answer to a public call while the node lease is not valid, such as after a freeze.
const LEASE_NOT_VALID_MESSAGE: &str = "the node lease is not valid";
/// The answer to a public call that was still open when its serving period ended.
const STOPPED_SERVING_MESSAGE: &str =
    "the server process stopped serving during the call; retry it";
/// The answer to a public call on a standby instance before any serving period started.
const STARTING_MESSAGE: &str = "the node is starting";
/// The answer to a public call that reaches a serving instance after its period stepped down.
const STEPPED_DOWN_MESSAGE: &str = "this server process stepped down; retry the call";
/// The answer to a public call on a standby instance that a serving instance replaced.
const REPLACED_MESSAGE: &str = "this connection is closing; reconnect and retry the call";
/// A standby instance closes each connection this soon, so its clients reconnect to the active.
const STANDBY_CONNECTION_AGE: Duration = Duration::from_secs(3);
/// How long an aged standby connection may finish its calls; AdminService answers at once.
const STANDBY_CONNECTION_AGE_GRACE: Duration = Duration::from_secs(1);

/// Whether an instance belongs to a standby phase or to a serving period.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum GrpcInstancePhase {
    /// Public services refuse calls, and connections are closed after [`STANDBY_CONNECTION_AGE`].
    Standby,
    /// Public services serve once activated; connections have no age limit.
    Serving,
}

/// What every gRPC server instance of the process shares.
pub(super) struct GrpcSettings {
    /// Bound once, so connections queue between instances instead of being refused.
    pub(super) listener: Arc<TcpListener>,
    /// Connections that an instance accepted while it stopped accepting, for its successor.
    pub(super) handed_over_connections: Arc<HandedOverConnections>,
    pub(super) max_message_bytes: usize,
    pub(super) api_requests: dexzd_metrics::ApiRequests,
    pub(super) api_latency: dexzd_metrics::ApiLatency,
    pub(super) authenticator: Option<Arc<PublicApiAuthenticator>>,
    /// Answers AdminService calls on serving instances.
    pub(super) serving_instance_administration: Arc<dyn ActiveNodeAdministration>,
    /// Answers AdminService calls on standby-phase instances; a serving process refuses their
    /// step downs at once.
    pub(super) standby_instance_administration: Arc<dyn ActiveNodeAdministration>,
    pub(super) health: HealthStatus,
    /// Public calls answer only while it is valid, so a resumed process never serves stale state.
    pub(super) lease_validity_deadline: LeaseValidityDeadline,
}

/// A serving period's public services, which its serving instance serves from the first call.
pub(super) struct PublicServices {
    pub(super) flow_service: FlowServiceServer<DexFlowService>,
    pub(super) worker_task_service: WorkerTaskServiceServer<WorkerTaskService>,
}

/// A tonic server instance whose public services answer UNAVAILABLE until activated.
pub(super) struct GrpcServer {
    pub(super) health: HealthStatus,
    flow_service_gate: StartupService<FlowServiceServer<DexFlowService>>,
    worker_task_service_gate: StartupService<WorkerTaskServiceServer<WorkerTaskService>>,
    /// Cancelled once a newer instance takes new connections; existing ones keep running.
    stopped_accepting: CancellationToken,
    pub(super) stop: CancellationToken,
    pub(super) task: JoinHandle<Result<(), tonic::transport::Error>>,
    /// Closes every connection of this instance; tonic's GOAWAY waits for open streams forever.
    connections_closed: CancellationToken,
}

impl GrpcServer {
    /// Starts a standby-phase instance on the shared listener; health and AdminService answer at once.
    pub(super) fn start_standby(settings: &GrpcSettings) -> Self {
        let (flow_service_gate, worker_task_service_gate) = new_gates(settings);
        Self::start_with_gates(
            settings,
            GrpcInstancePhase::Standby,
            flow_service_gate,
            worker_task_service_gate,
        )
    }

    /// Starts a serving instance whose public services serve `services` before it accepts a call.
    pub(super) fn start_serving(settings: &GrpcSettings, services: PublicServices) -> Self {
        let (flow_service_gate, worker_task_service_gate) = new_gates(settings);
        flow_service_gate.activate(services.flow_service);
        worker_task_service_gate.activate(services.worker_task_service);
        Self::start_with_gates(
            settings,
            GrpcInstancePhase::Serving,
            flow_service_gate,
            worker_task_service_gate,
        )
    }

    fn start_with_gates(
        settings: &GrpcSettings,
        phase: GrpcInstancePhase,
        flow_service_gate: StartupService<FlowServiceServer<DexFlowService>>,
        worker_task_service_gate: StartupService<WorkerTaskServiceServer<WorkerTaskService>>,
    ) -> Self {
        let administration = match phase {
            GrpcInstancePhase::Standby => settings.standby_instance_administration.clone(),
            GrpcInstancePhase::Serving => settings.serving_instance_administration.clone(),
        };
        let admin_service =
            DexAdminService::authenticated_server(administration, settings.authenticator.clone());
        let stop = CancellationToken::new();
        let stopped = stop.clone();
        let stopped_accepting = CancellationToken::new();
        let connections_closed = CancellationToken::new();
        let instance_listener = InstanceListener {
            listener: settings.listener.clone(),
            handed_over_connections: settings.handed_over_connections.clone(),
            stopped_accepting: stopped_accepting.clone(),
            connections_closed: connections_closed.clone(),
        };
        let mut builder = tonic::transport::Server::builder()
            .http2_keepalive_interval(Some(KEEPALIVE_INTERVAL))
            .http2_keepalive_timeout(Some(KEEPALIVE_TIMEOUT));
        if phase == GrpcInstancePhase::Standby {
            builder = builder
                .max_connection_age(STANDBY_CONNECTION_AGE)
                .max_connection_age_grace(STANDBY_CONNECTION_AGE_GRACE);
        }
        let task = tokio::spawn(
            builder
                .layer(RequestMetricsLayer::new(
                    settings.api_requests.clone(),
                    settings.api_latency.clone(),
                ))
                .layer(tower_layer::layer_fn(
                    client_deadline::client_deadline_layer,
                ))
                .add_service(settings.health.server(phase == GrpcInstancePhase::Serving))
                .add_service(public_api_authentication::authenticated(
                    flow_service_gate.clone(),
                    settings.authenticator.as_ref(),
                ))
                .add_service(public_api_authentication::authenticated(
                    worker_task_service_gate.clone(),
                    settings.authenticator.as_ref(),
                ))
                .add_service(admin_service)
                .serve_with_incoming_shutdown(
                    futures::stream::unfold(instance_listener, InstanceListener::next_connection),
                    async move { stopped.cancelled().await },
                ),
        );
        Self {
            health: settings.health.clone(),
            flow_service_gate,
            worker_task_service_gate,
            stopped_accepting,
            stop,
            task,
            connections_closed,
        }
    }

    /// Leaves new connections to a newer instance; open connections and their calls keep running.
    pub(super) fn stop_accepting(&self) {
        self.stopped_accepting.cancel();
    }

    /// Makes FlowService and WorkerTaskService answer that this process stepped down; AdminService keeps answering.
    pub(super) fn deactivate_public_services(&self) {
        self.flow_service_gate.set_state(GateState::SteppedDown);
        self.worker_task_service_gate
            .set_state(GateState::SteppedDown);
    }

    /// Makes this standby instance's public services ask callers to reconnect to its serving replacement.
    pub(super) fn refuse_public_calls_as_replaced(&self) {
        self.flow_service_gate.set_state(GateState::Replaced);
        self.worker_task_service_gate.set_state(GateState::Replaced);
    }

    /// Ends public calls still in their handler with UNAVAILABLE; started response streams and AdminService calls continue.
    pub(super) fn end_public_calls(&self) {
        self.flow_service_gate.end_open_calls();
        self.worker_task_service_gate.end_open_calls();
    }

    /// Returns a wait until every accepted public call, response body included, has ended.
    pub(super) fn public_calls_ended(&self) -> impl Future<Output = ()> + Send + 'static {
        let flow_service_gate = self.flow_service_gate.clone();
        let worker_task_service_gate = self.worker_task_service_gate.clone();
        async move {
            tokio::join!(
                flow_service_gate.wait_for_calls(),
                worker_task_service_gate.wait_for_calls(),
            );
        }
    }

    /// Once `answered` resolves, sends GOAWAY and waits up to `budget` for open calls; then closes
    /// every connection of this instance.
    pub(super) async fn retire_after(self, answered: oneshot::Receiver<()>, budget: Duration) {
        // A dropped sender also means the answer went out.
        drop(answered.await);
        tokio::time::sleep(ANSWER_TRANSPORT_GRACE).await;
        self.retire_now(budget).await;
    }

    /// Sends GOAWAY now and waits up to `budget` for open calls; then closes every connection of
    /// this instance.
    pub(super) async fn retire_now(mut self, budget: Duration) {
        self.stop.cancel();
        match tokio::time::timeout(budget, &mut self.task).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(error))) => tracing::warn!(%error, "a retired gRPC server failed"),
            Ok(Err(error)) => tracing::warn!(%error, "a retired gRPC server task failed"),
            Err(_) => {
                tracing::warn!("a retired gRPC server kept open calls; closing them");
                self.connections_closed.cancel();
            }
        }
    }

    pub(super) async fn abort(mut self) {
        self.stop.cancel();
        self.task.abort();
        match (&mut self.task).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(%error, "startup gRPC server failed"),
            Err(join_error) if join_error.is_cancelled() => {}
            Err(join_error) => {
                tracing::warn!(%join_error, "startup gRPC server task failed");
            }
        }
    }
}

impl Drop for GrpcServer {
    fn drop(&mut self) {
        self.stop.cancel();
        self.task.abort();
        // Aborting the accept loop leaves tonic's per-connection tasks running.
        self.connections_closed.cancel();
    }
}

/// Connections that an instance accepted while it stopped accepting, which its successor serves.
pub(super) struct HandedOverConnections {
    sender: mpsc::UnboundedSender<TcpStream>,
    receiver: Mutex<mpsc::UnboundedReceiver<TcpStream>>,
}

impl HandedOverConnections {
    pub(super) fn new() -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();
        Self {
            sender,
            receiver: Mutex::new(receiver),
        }
    }

    fn hand_over(&self, stream: TcpStream) {
        self.sender
            .send(stream)
            .expect("the receiver lives as long as the sender");
    }

    async fn take(&self) -> TcpStream {
        self.receiver
            .lock()
            .await
            .recv()
            .await
            .expect("the sender lives as long as the receiver")
    }
}

/// The shared listener as one instance sees it: it accepts until a newer instance takes over.
struct InstanceListener {
    listener: Arc<TcpListener>,
    handed_over_connections: Arc<HandedOverConnections>,
    stopped_accepting: CancellationToken,
    connections_closed: CancellationToken,
}

impl InstanceListener {
    /// Returns the next connection for this instance; after it stopped accepting, none ever comes.
    async fn next_connection(self) -> Option<(std::io::Result<InstanceConnection>, Self)> {
        loop {
            let accepted = tokio::select! {
                biased;
                () = self.stopped_accepting.cancelled() => {
                    // An ended stream would make tonic send GOAWAY; that is the retirement's decision.
                    return std::future::pending().await;
                }
                stream = self.handed_over_connections.take() => Ok(stream),
                accepted = self.listener.accept() => accepted.map(|(stream, _)| stream),
            };
            let stream = match accepted {
                // Accepted while this instance stopped accepting; a GOAWAY would meet its first call.
                Ok(stream) if self.stopped_accepting.is_cancelled() => {
                    self.handed_over_connections.hand_over(stream);
                    continue;
                }
                Ok(stream) => stream,
                Err(error) => return Some((Err(error), self)),
            };
            // Without TCP_NODELAY, Nagle plus delayed ACK stalls small replies for about 40 ms.
            if let Err(error) = stream.set_nodelay(true) {
                tracing::warn!(%error, "failed to set TCP_NODELAY on a gRPC connection");
            }
            let connection = InstanceConnection {
                stream,
                // A child token per connection keeps I/O polls off the shared token's lock.
                closed: Box::pin(self.connections_closed.child_token().cancelled_owned()),
            };
            return Some((Ok(connection), self));
        }
    }
}

/// A connection of one instance, which fails its reads and writes once that instance closes it.
struct InstanceConnection {
    stream: TcpStream,
    /// Polled on every read and write, so closing also wakes an idle connection.
    closed: Pin<Box<WaitForCancellationFutureOwned>>,
}

impl InstanceConnection {
    /// Returns an error once the instance closed its connections, registering the wakeup otherwise.
    fn poll_closed(&mut self, context: &mut Context<'_>) -> Poll<std::io::Error> {
        self.closed.as_mut().poll(context).map(|()| {
            std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "the retired gRPC server instance closed this connection",
            )
        })
    }
}

impl AsyncRead for InstanceConnection {
    fn poll_read(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let connection = self.get_mut();
        if let Poll::Ready(error) = connection.poll_closed(context) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut connection.stream).poll_read(context, buffer)
    }
}

impl AsyncWrite for InstanceConnection {
    fn poll_write(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let connection = self.get_mut();
        if let Poll::Ready(error) = connection.poll_closed(context) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut connection.stream).poll_write(context, buffer)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffers: &[IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let connection = self.get_mut();
        if let Poll::Ready(error) = connection.poll_closed(context) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut connection.stream).poll_write_vectored(context, buffers)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let connection = self.get_mut();
        if let Poll::Ready(error) = connection.poll_closed(context) {
            return Poll::Ready(Err(error));
        }
        Pin::new(&mut connection.stream).poll_flush(context)
    }

    fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().stream).poll_shutdown(context)
    }
}

impl Connected for InstanceConnection {
    type ConnectInfo = TcpConnectInfo;

    fn connect_info(&self) -> Self::ConnectInfo {
        self.stream.connect_info()
    }
}

/// Returns new FlowService and WorkerTaskService gates, which answer that the node is starting.
fn new_gates(
    settings: &GrpcSettings,
) -> (
    StartupService<FlowServiceServer<DexFlowService>>,
    StartupService<WorkerTaskServiceServer<WorkerTaskService>>,
) {
    (
        StartupService::new(settings.lease_validity_deadline.clone()),
        StartupService::new(settings.lease_validity_deadline.clone()),
    )
}

/// What a gate does with a public call: serve it, or refuse it with a retryable reason.
enum GateState<S> {
    /// No serving period has used this instance yet.
    Starting,
    Serving(S),
    /// This instance's serving period stepped down.
    SteppedDown,
    /// A serving instance replaced this standby instance, which closes its connections.
    Replaced,
}

#[derive(Clone)]
pub(super) struct StartupService<S> {
    state: Arc<RwLock<GateState<S>>>,
    lease_validity_deadline: LeaseValidityDeadline,
    /// Every accepted call until its response body is dropped; a body can still read the store.
    calls: TaskTracker,
    /// Ends this instance's open calls; every serving period runs on an instance of its own.
    period_end: CancellationToken,
}

impl<S> StartupService<S> {
    fn new(lease_validity_deadline: LeaseValidityDeadline) -> Self {
        Self {
            state: Arc::new(RwLock::new(GateState::Starting)),
            lease_validity_deadline,
            calls: TaskTracker::new(),
            period_end: CancellationToken::new(),
        }
    }

    async fn wait_for_calls(&self) {
        self.calls.close();
        self.calls.wait().await;
    }

    /// Answers UNAVAILABLE to calls whose handler still runs, dropping their service clones and store handles.
    fn end_open_calls(&self) {
        self.period_end.cancel();
    }

    fn activate(&self, service: S) {
        self.set_state(GateState::Serving(service));
    }

    fn set_state(&self, state: GateState<S>) {
        *self
            .state
            .write()
            .expect("startup service lock is poisoned only if a holder panicked") = state;
    }
}

impl<S: NamedService> NamedService for StartupService<S> {
    const NAME: &'static str = S::NAME;
}

impl<S> Service<http::Request<Body>> for StartupService<S>
where
    S: Service<http::Request<Body>, Response = http::Response<Body>, Error = Infallible>
        + Clone
        + Send
        + Sync
        + 'static,
    S::Future: Send + 'static,
{
    type Response = http::Response<Body>;
    type Error = Infallible;
    type Future = BoxFuture<Self::Response, Self::Error>;

    fn poll_ready(&mut self, _context: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: http::Request<Body>) -> Self::Future {
        let serving = match &*self
            .state
            .read()
            .expect("startup service lock is poisoned only if a holder panicked")
        {
            GateState::Serving(service) => Ok(service.clone()),
            GateState::Starting => Err(STARTING_MESSAGE),
            GateState::SteppedDown => Err(STEPPED_DOWN_MESSAGE),
            GateState::Replaced => Err(REPLACED_MESSAGE),
        };
        let lease_validity_deadline = self.lease_validity_deadline.clone();
        let period_end = self.period_end.clone();
        // Taken with the service clone, so a drain that starts after it waits for this call.
        let call = self.calls.token();
        Box::pin(async move {
            let mut service = match serving {
                Ok(service) => service,
                Err(refusal) => return Ok(Status::unavailable(refusal).into_http()),
            };
            if !lease_validity_deadline.is_valid_at(Instant::now()) {
                return Ok(Status::unavailable(LEASE_NOT_VALID_MESSAGE).into_http());
            }
            let response = tokio::select! {
                biased;
                () = period_end.cancelled() => {
                    return Ok(Status::unavailable(STOPPED_SERVING_MESSAGE).into_http());
                }
                response = service.call(request) => response?,
            };
            // A later period may hold a valid lease again; this period's answer must not pass it.
            if period_end.is_cancelled() {
                return Ok(Status::unavailable(STOPPED_SERVING_MESSAGE).into_http());
            }
            // A freeze during the call can outlast the lease, so the answer may already be stale.
            if !lease_validity_deadline.is_valid_at(Instant::now()) {
                return Ok(Status::unavailable(LEASE_NOT_VALID_MESSAGE).into_http());
            }
            Ok(response.map(|body| {
                Body::new(body.map_frame(move |frame| {
                    let _ongoing_call = &call;
                    frame
                }))
            }))
        })
    }
}
