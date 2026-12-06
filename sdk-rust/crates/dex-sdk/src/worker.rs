// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

use crate::client::flow_service_tls::flow_service_endpoint;
use crate::credential::CredentialChannel;
use dex_protocol::dex::SyncAttributeIndexRequest;
use dex_protocol::dex::flow_service_client::FlowServiceClient;
use tokio::runtime::Runtime;
use tokio::sync::watch;

use crate::flow_definition::{collect_flow_definitions, upload_flow_definitions_at_worker_start};
use crate::server_protocol::{NegotiatedServerProtocolVersion, negotiate_server_protocol};
use crate::value_hydrator::ValueHydrator;
use crate::worker_dispatcher::WorkerDispatcher;
use crate::worker_pull::PullWorker;
use crate::{BlobCache, FlowDefinitionDocument, Registry, SdkError, SdkResult, WorkerOptions};

const CREATED: u8 = 0;
const RUNNING: u8 = 1;
const STOPPED: u8 = 2;
const STOP_REQUESTED_BEFORE_START: u8 = 3;

/// Whether a Stop cancels the protocol negotiation and Attribute-index synchronization of Start.
#[derive(Clone, Copy, PartialEq, Eq)]
enum StartupCancellation {
    /// Stop cancels in-flight startup requests; Start returns `CANCELLED`.
    OnStop,
    /// Stop preceded Start; startup runs to completion as before 1.45.10.
    Disabled,
}

/// Runs registered Flow Step and RPC handlers through outbound task streams.
///
/// A Worker owns an internal Tokio runtime and is one-shot. [`Self::start`] negotiates the Server
/// protocol, synchronizes Attribute indexes, then blocks while serving. Call [`Self::stop`]
/// from another thread to request graceful shutdown. The Worker runs at most the configured number
/// of handlers concurrently and needs only an outbound connection to Dex. See [`crate::PullWorkerOptions`].
///
/// # Examples
///
/// ```no_run
/// use dex_sdk::{BlobCache, BlobCacheConfig, Registry, Worker, WorkerOptions};
/// use std::sync::Arc;
///
/// let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
///     "/tmp/dex-blobs", 64 * 1024 * 1024, 0,
/// )?)?);
/// let worker = Worker::try_new(Registry::new(), cache, WorkerOptions::new())?;
/// worker.start()?;
/// # Ok::<(), Box<dyn std::error::Error>>(())
/// ```
pub struct Worker {
    runtime: Runtime,
    flow_service: FlowServiceClient<CredentialChannel>,
    attribute_indexes: HashMap<String, i32>,
    flow_types: BTreeSet<String>,
    flow_definitions: Vec<FlowDefinitionDocument>,
    attribute_index_sync_timeout: std::time::Duration,
    pull: PullWorker,
    shutdown: watch::Sender<bool>,
    state: AtomicU8,
    negotiated_protocol_version: NegotiatedServerProtocolVersion,
}

impl Worker {
    /// Creates a Worker or panics when options or runtime initialization are invalid.
    ///
    /// # Panics
    ///
    /// Panics for invalid pull options, zero index-sync timeout, invalid Dex endpoint, or Tokio
    /// runtime creation failure. Invalid TLS settings also panic. Prefer [`Self::try_new`] for recoverable startup.
    pub fn new(registry: Registry, blob_cache: Arc<BlobCache>, options: WorkerOptions) -> Self {
        Self::try_new(registry, blob_cache, options)
            .unwrap_or_else(|error| panic!("cannot create Rust Worker: {error}"))
    }

    /// Creates a one-shot pull Worker with a lazy outbound connection.
    ///
    /// # Errors
    ///
    /// Returns [`SdkError::FlowDefinition`] for invalid Worker options, or Service for runtime
    /// and endpoint initialization failures. Invalid TLS options return [`SdkError::InvalidArgument`].
    /// The connection is lazy; certificate and handshake failures occur during [`Self::start`].
    /// Changed in 1.45.0: this method reads the configured Flow definition files. It returns
    /// [`SdkError::FlowDefinition`] when two Flow definition sources share a Flow type, or an
    /// in-memory document is not a Flow Definition Graph 2.x naming its Flow type, or a
    /// Flow definition path is missing or invalid.
    pub fn try_new(
        registry: Registry,
        blob_cache: Arc<BlobCache>,
        mut options: WorkerOptions,
    ) -> SdkResult<Self> {
        let (flow_definition_paths, flow_definition_documents) =
            options.take_flow_definition_sources();
        let flow_definitions =
            collect_flow_definitions(flow_definition_paths, flow_definition_documents)?;
        let runtime = Runtime::new().map_err(service_error)?;
        if options.attribute_index_sync_timeout_value().is_zero() {
            return Err(SdkError::FlowDefinition {
                message: "attribute index sync timeout must be positive".to_string(),
            });
        }
        let endpoint = flow_service_endpoint(
            options.server_address_value(),
            options.flow_service_tls_value(),
            "worker",
        )?;
        let flow_service = {
            let _runtime_guard = runtime.enter();
            options
                .grpc_message_limits()
                .flow_service_client(&endpoint, options.credential_value())
        };
        let pull_channel = {
            let _runtime_guard = runtime.enter();
            crate::worker_pull::outbound_task_channel(endpoint, options.credential_value())
        };
        let attribute_indexes = registry.attribute_indexes().clone();
        let flow_types = registry.flow_types().into_iter().collect();
        let hydrator = ValueHydrator::new(flow_service.clone(), blob_cache);
        let negotiated_protocol_version = NegotiatedServerProtocolVersion::default();
        let dispatcher =
            WorkerDispatcher::new(registry, hydrator, negotiated_protocol_version.clone());
        let pull = PullWorker::new(
            options.pull_value(),
            &dispatcher,
            pull_channel,
            options.grpc_message_limits(),
        )?;
        let (shutdown, _) = watch::channel(false);
        Ok(Self {
            runtime,
            flow_service,
            attribute_indexes,
            flow_types,
            flow_definitions,
            attribute_index_sync_timeout: options.attribute_index_sync_timeout_value(),
            pull,
            shutdown,
            state: AtomicU8::new(CREATED),
            negotiated_protocol_version,
        })
    }

    /// Negotiates protocol, synchronizes Attribute indexes, and serves until stopped or failed.
    ///
    /// Changed in 1.23.0: busy streams send transport keepalives during handler execution.
    /// These preserve the connection; handlers must still record progress within their heartbeat timeout.
    ///
    /// Changed in 1.45.0: after Attribute-index synchronization and before opening task streams,
    /// the Worker uploads the Flow definitions configured with
    /// [`WorkerOptions::flow_definition_paths`] and [`WorkerOptions::flow_definitions`]. An upload
    /// failure is logged as a warning and does not stop the Worker.
    ///
    /// Stream errors are logged and retried. After [`Self::stop`], this method drains
    /// active handlers for the configured timeout, cancels any remaining handlers, and waits for
    /// them to return. Call this method only once, on a dedicated thread.
    ///
    /// # Errors
    ///
    /// Returns FlowDefinition if called more than once, or Service for index synchronization,
    /// timeout, incompatible Server protocol, and server failures. An unreachable Server returns
    /// the Service error carrying the original gRPC status code, such as `UNAVAILABLE`.
    /// Startup also fails with a Service error whose code is `FAILED_PRECONDITION` when
    /// `max_concurrent_tasks` exceeds the Server setting `matching.maxConcurrentTasksCap`. The
    /// first registered stream reports that setting; the Worker then half-closes its streams.
    /// Returns a service error exposing [`SdkError::pull_registration_error`] after draining when permanent-rejection shutdown is enabled.
    ///
    /// Changed in 1.45.1: with a non-empty [`crate::PullWorkerOptions::task_queue`], startup fails
    /// with a Service error before Attribute-index synchronization when the Server protocol is
    /// older than 5. A stream that the Server confirms for a different task queue is a permanent
    /// rejection with the gRPC code `FAILED_PRECONDITION`.
    ///
    /// Changed in 1.45.7: the `max_concurrent_tasks` failure applies to an explicit value of a
    /// fixed Worker. Without that setting, or in an adaptive Worker, the Worker clamps the value
    /// to the Server setting instead, with a WARN log; see
    /// [`crate::PullWorkerOptions::max_concurrent_tasks`] and
    /// [`crate::PullWorkerOptions::min_open_slots`]. Startup also fails with
    /// `FAILED_PRECONDITION` when the clamped value leaves no room for the reserved RPC slots or
    /// the floor.
    ///
    /// Changed in 1.45.10: a [`Self::stop`] during protocol negotiation or Attribute-index
    /// synchronization cancels that request. Start then returns a Service error with the gRPC
    /// code `CANCELLED` and the detail "Worker stopped during startup". Before, Start waited for
    /// the request to finish or time out. A Stop requested before the first Start keeps the earlier
    /// result: Start still negotiates and synchronizes, then returns `Ok(())` without serving tasks.
    /// A second Start returns its error without reporting it to [`Self::wait_pull_registered`].
    pub fn start(&self) -> SdkResult<()> {
        // Only the call that claims the start publishes the registration result.
        let startup_cancellation = self.claim_start()?;
        let result = self.start_worker(startup_cancellation);
        self.pull
            .registration
            .finish(result.as_ref().err().cloned());
        result
    }

    /// Moves the Worker to RUNNING once and reports whether Stop may cancel startup requests.
    ///
    /// Returns [`StartupCancellation::Disabled`] when Stop preceded this first Start, which keeps
    /// the published result of `stop(); start()`. Returns an error for any later Start.
    fn claim_start(&self) -> SdkResult<StartupCancellation> {
        let started_once = || SdkError::FlowDefinition {
            message: "Worker can only be started once".to_string(),
        };
        match self
            .state
            .compare_exchange(CREATED, RUNNING, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => Ok(StartupCancellation::OnStop),
            Err(STOP_REQUESTED_BEFORE_START) => self
                .state
                .compare_exchange(
                    STOP_REQUESTED_BEFORE_START,
                    RUNNING,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .map(|_| StartupCancellation::Disabled)
                .map_err(|_| started_once()),
            Err(_) => Err(started_once()),
        }
    }

    fn start_worker(&self, startup_cancellation: StartupCancellation) -> SdkResult<()> {
        let shutdown = self.shutdown.subscribe();
        let mut flow_service = self.flow_service.clone();
        // The timeout is built inside block_on because it needs the runtime's timer.
        let server_info_result = self.runtime.block_on(async {
            self.unless_stop_requested(
                startup_cancellation,
                tokio::time::timeout(
                    self.attribute_index_sync_timeout,
                    flow_service.get_server_info(()),
                ),
            )
            .await
        });
        let Some(server_info_result) = server_info_result else {
            self.state.store(STOPPED, Ordering::Release);
            return Err(stopped_during_startup_error());
        };
        let server_info = match server_info_result {
            Ok(Ok(response)) => response.into_inner(),
            Ok(Err(status)) => {
                self.state.store(STOPPED, Ordering::Release);
                return Err(SdkError::from_status(
                    status,
                    "get_server_info",
                    None,
                    crate::sdk_error::FlowTargetRequirement::None,
                ));
            }
            Err(elapsed) => {
                self.state.store(STOPPED, Ordering::Release);
                return Err(service_error(format!("GetServerInfo: {elapsed}")));
            }
        };
        let negotiated_protocol_version =
            negotiate_server_protocol(&server_info).map_err(|error| {
                self.state.store(STOPPED, Ordering::Release);
                service_error(error)
            })?;
        self.negotiated_protocol_version
            .store(negotiated_protocol_version);
        self.negotiated_protocol_version
            .require_named_task_queue_support(&self.pull.task_queue, "pull Worker")
            .map_err(|error| {
                self.state.store(STOPPED, Ordering::Release);
                service_error(error)
            })?;
        let sync_result = self.runtime.block_on(async {
            self.unless_stop_requested(
                startup_cancellation,
                tokio::time::timeout(
                    self.attribute_index_sync_timeout,
                    flow_service.sync_attribute_indexes(SyncAttributeIndexRequest {
                        attribute_indexes: self.attribute_indexes.clone(),
                    }),
                ),
            )
            .await
        });
        match sync_result {
            None => {
                self.state.store(STOPPED, Ordering::Release);
                return Err(stopped_during_startup_error());
            }
            Some(Ok(Ok(_))) => {}
            Some(Ok(Err(status))) => {
                self.state.store(STOPPED, Ordering::Release);
                return Err(service_error(status));
            }
            Some(Err(elapsed)) => {
                self.state.store(STOPPED, Ordering::Release);
                return Err(service_error(elapsed));
            }
        }
        if !self.flow_definitions.is_empty() {
            let mut upload_shutdown = self.shutdown.subscribe();
            self.runtime.block_on(async {
                // Stop cancels an in-flight upload by dropping its future.
                tokio::select! {
                    () = upload_flow_definitions_at_worker_start(
                        &flow_service,
                        self.attribute_index_sync_timeout,
                        &self.flow_definitions,
                        &self.flow_types,
                    ) => {}
                    _ = upload_shutdown.wait_for(|is_stopped| *is_stopped) => {}
                }
            });
        }
        let result = self.runtime.block_on(self.pull.run(shutdown));
        self.state.store(STOPPED, Ordering::Release);
        result
    }

    /// Returns `None` when [`Self::stop`] is requested before `request` completes, dropping it.
    /// With [`StartupCancellation::Disabled`], it always returns `request`'s output.
    async fn unless_stop_requested<T>(
        &self,
        startup_cancellation: StartupCancellation,
        request: impl Future<Output = T>,
    ) -> Option<T> {
        if startup_cancellation == StartupCancellation::Disabled {
            return Some(request.await);
        }
        let mut stop_requested = self.shutdown.subscribe();
        tokio::select! {
            biased;
            // The Worker owns the sender, so the wait ends only when Stop is requested.
            _ = stop_requested.wait_for(|is_stopped| *is_stopped) => None,
            output = request => Some(output),
        }
    }

    /// Waits until a Step-and-RPC slot and, when reserved, an RPC-only slot have registered once.
    ///
    /// Safe before or after [`Self::start`] and for concurrent callers. Start the Worker on a
    /// dedicated thread. Drop this future to cancel the wait, or use `tokio::time::timeout`.
    /// Completion remains latched after shutdown; use [`Self::pull_registration_state`] for probes.
    ///
    /// # Errors
    ///
    /// Returns a service error exposing [`SdkError::pull_registration_error`] for a permanent rejection without another registered
    /// stream before readiness. Returns the startup error if startup fails, or InvalidArgument
    /// for shutdown before readiness.
    /// When `max_concurrent_tasks` exceeds the Server setting `matching.maxConcurrentTasksCap`,
    /// readiness is never reported and this returns the same `FAILED_PRECONDITION` Service error
    /// as [`Self::start`].
    ///
    /// ```no_run
    /// # async fn ready(worker: &dex_sdk::Worker) -> Result<(), Box<dyn std::error::Error>> {
    /// tokio::time::timeout(std::time::Duration::from_secs(10), worker.wait_pull_registered()).await??;
    /// assert!(worker.pull_registration_state().is_ready);
    /// # Ok(()) }
    /// ```
    pub async fn wait_pull_registered(&self) -> SdkResult<()> {
        self.pull.registration.wait().await
    }

    /// Returns zero for the obsolete reserved-RPC decline counter.
    ///
    /// Deprecated: the Server assigns work to reserved slots, and the Worker never declines tasks
    /// for capacity. This method remains callable after shutdown and is safe for concurrent reads.
    /// Remove calls to it; existing callers keep compiling with a deprecation warning.
    ///
    /// ```no_run
    /// # fn inspect(worker: &dex_sdk::Worker) {
    /// #[expect(deprecated, reason = "the counter is kept for source compatibility")]
    /// let declines: u64 = worker.pull_reserved_rpc_declines();
    /// assert_eq!(declines, 0);
    /// # }
    /// ```
    #[deprecated(note = "reserved slots never decline for capacity; this counter is always zero")]
    pub fn pull_reserved_rpc_declines(&self) -> u64 {
        0
    }

    /// Returns the task queue this Worker pulls; the empty string means the default task queue.
    ///
    /// It is the value of [`crate::PullWorkerOptions::task_queue`] and never changes. Every pull
    /// stream of this Worker registers it. Use it to label readiness probes and logs when a
    /// process runs one Worker per task queue.
    ///
    /// Since 1.45.1.
    ///
    /// ```no_run
    /// # fn report(worker: &dex_sdk::Worker) {
    /// let state = worker.pull_registration_state();
    /// println!("task queue {:?} ready: {}", worker.task_queue(), state.is_ready);
    /// # }
    /// ```
    pub fn task_queue(&self) -> &str {
        &self.pull.task_queue
    }

    /// Returns an independent snapshot of current pull slot-kind registrations.
    ///
    /// Readiness latches after each required slot kind registers once. Only a permanent rejection with no
    /// registered stream makes it false. Successful registration clears that slot kind's error.
    /// Transient disconnects and Stop do not clear readiness. See [`Self::wait_pull_registered`] for a startup and probe example.
    pub fn pull_registration_state(&self) -> crate::PullRegistrationState {
        self.pull.registration.snapshot()
    }

    /// Returns an independent snapshot of the Worker's slot streams.
    ///
    /// Use it to observe how many Server streams the Worker holds and how many of them are busy,
    /// for example in a debug endpoint or a periodic log line. It is most useful for an adaptive
    /// Worker, whose [`crate::PullWorkerOptions::min_open_slots`] is below `max_concurrent_tasks`
    /// and whose stream count varies with load. It is safe to call from any thread before,
    /// during, or after [`Self::start`] and [`Self::stop`], and it does not block on the network.
    /// Readiness is separate: use [`Self::pull_registration_state`] or
    /// [`Self::wait_pull_registered`] for probes. Before Start the counts are zero, and the
    /// capacities come from the options; the first registration may lower them to the Server cap.
    /// See [`crate::PullSlotStreamState`] for the meaning of each field.
    ///
    /// Since 1.45.7.
    ///
    /// ```no_run
    /// # fn report(worker: &dex_sdk::Worker) {
    /// let state = worker.pull_slot_stream_state();
    /// println!(
    ///     "open={} busy={} idle={} rpc_only={} orphaned={} capacity={}",
    ///     state.open,
    ///     state.busy,
    ///     state.idle,
    ///     state.rpc_only_open,
    ///     state.orphaned_handlers,
    ///     state.total_capacity
    /// );
    /// # }
    /// ```
    pub fn pull_slot_stream_state(&self) -> crate::PullSlotStreamState {
        self.pull.slot_stream_state()
    }

    /// Requests shutdown of a running Worker and returns immediately.
    ///
    /// Calling `stop` before or after `start` is safe; [`Self::start`] observes the shutdown signal.
    /// No new handler starts after this request. Idle streams half-close immediately; busy streams
    /// finish their handler and send its final output before half-closing. Task frames arriving
    /// after Stop are dropped without invoking a handler, including after half-close. Streams keep
    /// reading until the Server ends them or the drain deadline expires. At that deadline, busy
    /// streams whose final output is not yet queued are reset and their handlers are cancelled;
    /// [`Self::start`] waits for their return. Dex treats a task on a reset stream as one that may
    /// have run. A busy stream whose final output is already queued still sends it and half-closes.
    /// A stream whose last final output Dex has not yet acknowledged with a new task waits up to
    /// five seconds past the drain deadline for the Server to end it, even after its handler has
    /// returned. [`Self::start`] can therefore return up to five seconds after the drain deadline.
    /// Every other stream still open at the deadline, including one blocked on a send, is reset.
    /// Stop is idempotent.
    /// Changed in 1.35.0: tasks received after Stop are returned without running or consuming a
    /// retry. Draining preserves final output before the stream closes. Use this method for
    /// graceful shutdown and join the thread running [`Self::start`] before releasing resources.
    /// Changed in 1.45.10: a Stop during startup also cancels an in-flight protocol negotiation or
    /// Attribute-index synchronization, so [`Self::start`] returns promptly with `CANCELLED`.
    pub fn stop(&self) {
        let is_before_first_start = self
            .state
            .compare_exchange(
                CREATED,
                STOP_REQUESTED_BEFORE_START,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok();
        tracing::debug!(is_before_first_start, "dex Worker stop requested");
        self.pull.stop_accepting_tasks();
        self.pull.registration.finish(None);
        self.shutdown.send_replace(true);
    }
}

fn stopped_during_startup_error() -> SdkError {
    SdkError::from_status(
        tonic::Status::cancelled("Worker stopped during startup"),
        "worker start",
        None,
        crate::sdk_error::FlowTargetRequirement::None,
    )
}

fn service_error(error: impl std::fmt::Display) -> SdkError {
    SdkError::Service {
        service: crate::ServiceError::local("worker", error.to_string()),
    }
}
