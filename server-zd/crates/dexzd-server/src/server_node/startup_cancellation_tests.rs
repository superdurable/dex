// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dexzd_engine::{EngineStartError, PartitionEffectRebuildError};
use dexzd_keyspace::PartitionId;
use dexzd_protocol::dexzd::v1::NodeLease;
use prost::Message;
use s3local::{
    ChecksumAlgorithm, Durability, EtagMode, PutObjectRequest, Store, StoreConfig,
    UploadChecksumExpectations,
};
use s3local_server::ServerConfig;
use tokio::net::TcpListener;
use tokio::sync::{Notify, watch};

use super::bounded_teardown::CancelledStartEffectsWait;
use super::{LeaseExpiryResponse, PublicApiListener, start_server};
use crate::ServerError;
use crate::config::{Config, CredentialSource};

const BUCKET: &str = "dex-serve";
const NODE_ID: &str = "serve-node";
const STARTUP_BUDGET: Duration = Duration::from_secs(10);
const RELEASE_BUDGET: Duration = Duration::from_secs(5);
/// Well below the 30-second S3 request timeout that a stalled startup check would wait for.
const CANCELLATION_BUDGET: Duration = Duration::from_secs(5);
/// A fresh start, the 2-second effect task budget, and the lease release, on a loaded host.
const OVERRUN_START_BUDGET: Duration = Duration::from_secs(20);

/// A serve start that waits for a lease another process holds can be aborted and frees its port.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_aborted_serve_start_waiting_for_a_held_lease_releases_the_grpc_listener() {
    let directory = tempfile::tempdir().expect("test directory");
    let store = Store::open(&StoreConfig {
        root_directory: directory.path().join("s3"),
        durability: Durability::Relaxed,
        etag_mode: EtagMode::Md5,
    })
    .expect("the object store opens");
    store
        .create_bucket(BUCKET, false)
        .expect("the bucket is created");
    put_lease_held_by_another_process(&store);
    let object_store_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the object store listener binds");
    let object_store = s3local_server::start_with_config(
        Arc::new(store),
        object_store_listener,
        ServerConfig {
            data_directory: directory.path().join("s3"),
            ..ServerConfig::default()
        },
    )
    .expect("the object store serves");

    let api_listen = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free loopback port exists");
    let mut configuration = Config::default();
    configuration.cluster.node_id = NODE_ID.to_owned();
    configuration.cluster.partition_count = 16;
    configuration.object_store.endpoint = format!("http://{}", object_store.local_address());
    configuration.object_store.region = "us-east-1".to_owned();
    configuration.object_store.bucket = BUCKET.to_owned();
    configuration.object_store.force_path_style = true;
    configuration.object_store.credentials_source = CredentialSource::Anonymous;
    configuration.local_storage.directory = directory.path().join("store");
    configuration.api.listen = api_listen;

    let (_cancellation_sender, mut cancellation) = watch::channel(false);
    let waiting = tokio::spawn(async move {
        start_server(
            &configuration,
            PublicApiListener::BindAfterConfigurationChecks,
            None,
            &mut cancellation,
            LeaseExpiryResponse::StopNodeOnly,
            CancelledStartEffectsWait::UntilStopped,
        )
        .await
        .map(|started| started.is_some())
    });
    tokio::time::timeout(STARTUP_BUDGET, async {
        while tokio::net::TcpStream::connect(api_listen).await.is_err() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the waiting serve start opens its early listener");
    assert!(
        !waiting.is_finished(),
        "the serve start must wait for the held lease"
    );
    waiting.abort();
    let Err(cancelled) = waiting.await else {
        panic!("the waiting serve start completed");
    };
    assert!(cancelled.is_cancelled());

    let rebound_listener = tokio::time::timeout(RELEASE_BUDGET, async {
        loop {
            match TcpListener::bind(api_listen).await {
                Ok(listener) => break listener,
                Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(error) => panic!("the aborted serve listener could not rebind: {error}"),
            }
        }
    })
    .await
    .expect("the aborted serve start releases its gRPC listener");
    drop(rebound_listener);
    object_store.shutdown().await;
}

/// A signal while the object store startup check waits on a silent endpoint cancels startup.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_signal_during_the_object_store_startup_check_cancels_startup_promptly() {
    let directory = tempfile::tempdir().expect("test directory");
    let silent_object_store = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the silent object store listener binds");
    let object_store_address = silent_object_store
        .local_addr()
        .expect("the silent object store listener has an address");
    let connection_accepted = Arc::new(Notify::new());
    let accepting = tokio::spawn({
        let connection_accepted = connection_accepted.clone();
        async move {
            // Connections stay open without a response, like a stalled object store.
            let mut open_connections = Vec::new();
            while let Ok((connection, _)) = silent_object_store.accept().await {
                open_connections.push(connection);
                connection_accepted.notify_one();
            }
        }
    });

    let api_listen = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free loopback port exists");
    let mut configuration = Config::default();
    configuration.cluster.node_id = NODE_ID.to_owned();
    configuration.cluster.partition_count = 16;
    configuration.object_store.endpoint = format!("http://{object_store_address}");
    configuration.object_store.region = "us-east-1".to_owned();
    configuration.object_store.bucket = BUCKET.to_owned();
    configuration.object_store.force_path_style = true;
    configuration.object_store.credentials_source = CredentialSource::Anonymous;
    configuration.local_storage.directory = directory.path().join("store");
    configuration.api.listen = api_listen;

    let (cancellation_sender, mut cancellation) = watch::channel(false);
    let starting = tokio::spawn(async move {
        start_server(
            &configuration,
            PublicApiListener::BindAfterConfigurationChecks,
            None,
            &mut cancellation,
            LeaseExpiryResponse::StopNodeOnly,
            CancelledStartEffectsWait::UntilStopped,
        )
        .await
        .map(|started| started.is_some())
    });
    tokio::time::timeout(STARTUP_BUDGET, connection_accepted.notified())
        .await
        .expect("startup connects to the object store");
    cancellation_sender.send_replace(true);
    let started = tokio::time::timeout(CANCELLATION_BUDGET, starting)
        .await
        .expect("startup stops before the object store request times out")
        .expect("the start task completes");
    assert!(
        !started.expect("a cancelled startup is not a failure"),
        "a cancelled startup does not serve"
    );
    accepting.abort();
}

/// A start cancelled after its effect tasks started reports their abandonment after releasing the lease.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancelled_start_whose_effect_tasks_overrun_reports_shutdown_incomplete() {
    let stalled = start_with_stalled_effect_teardown(RebuildHook::Cancel).await;
    assert!(
        matches!(
            &stalled.started,
            Err(ServerError::ShutdownIncomplete { steps }) if steps.contains("effect tasks")
        ),
        "the cancelled start must report its abandoned effect tasks: {:?}",
        stalled.started.map(|server| server.is_some())
    );
    assert!(
        stalled.has_bounded_wait,
        "a cancelled CLI start waits within the budget"
    );
    assert_eq!(
        stalled.lease.expires_at_unix_micros,
        i64::MIN,
        "the start released its lease before abandoning its effect tasks: {:?}",
        stalled.lease
    );
}

/// A rebuild error before a signal that arrives during the lease release waits for every effect task.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_error_before_a_signal_waits_for_effect_tasks_and_returns_the_start_error() {
    let stalled = start_with_stalled_effect_teardown(RebuildHook::FailThenCancel).await;
    assert!(
        matches!(
            &stalled.started,
            Err(ServerError::EngineStart {
                source: EngineStartError::PartitionEffectRebuild(error)
            }) if error.detail == INJECTED_REBUILD_FAILURE
        ),
        "the start must return its rebuild error: {:?}",
        stalled.started.map(|server| server.is_some())
    );
    assert!(
        !stalled.has_bounded_wait,
        "a failed start waits for its effect tasks even when a signal follows"
    );
    assert_eq!(
        stalled.lease.expires_at_unix_micros,
        i64::MIN,
        "the failed start released its lease: {:?}",
        stalled.lease
    );
}

/// How a start ended under [`STALLED_START`], and the lease it left.
struct StalledStart {
    started: Result<Option<super::RunningServer>, ServerError>,
    has_bounded_wait: bool,
    lease: NodeLease,
}

/// Starts a CLI-like server whose first partition rebuild runs `rebuild_hook`.
async fn start_with_stalled_effect_teardown(rebuild_hook: RebuildHook) -> StalledStart {
    let directory = tempfile::tempdir().expect("test directory");
    let store = Arc::new(
        Store::open(&StoreConfig {
            root_directory: directory.path().join("s3"),
            durability: Durability::Relaxed,
            etag_mode: EtagMode::Md5,
        })
        .expect("the object store opens"),
    );
    store
        .create_bucket(BUCKET, false)
        .expect("the bucket is created");
    let object_store_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the object store listener binds");
    let object_store = s3local_server::start_with_config(
        store.clone(),
        object_store_listener,
        ServerConfig {
            data_directory: directory.path().join("s3"),
            ..ServerConfig::default()
        },
    )
    .expect("the object store serves");
    let mut configuration = Config::default();
    configuration.cluster.node_id = NODE_ID.to_owned();
    configuration.cluster.partition_count = 16;
    configuration.object_store.endpoint = format!("http://{}", object_store.local_address());
    configuration.object_store.region = "us-east-1".to_owned();
    configuration.object_store.bucket = BUCKET.to_owned();
    configuration.object_store.force_path_style = true;
    configuration.object_store.credentials_source = CredentialSource::Anonymous;
    configuration.local_storage.directory = directory.path().join("store");
    configuration.api.listen = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free loopback port exists");

    let (cancellation, mut cancellation_receiver) = watch::channel(false);
    let has_bounded_wait = Arc::new(AtomicBool::new(false));
    let hook = StalledStartHook {
        cancellation,
        rebuild_hook,
        has_bounded_wait: has_bounded_wait.clone(),
    };
    // The budget expiry is the behavior under test; real object storage I/O rules out paused time.
    let started = tokio::time::timeout(
        OVERRUN_START_BUDGET,
        STALLED_START.scope(
            hook,
            start_server(
                &configuration,
                PublicApiListener::BindAfterConfigurationChecks,
                None,
                &mut cancellation_receiver,
                LeaseExpiryResponse::StopNodeOnly,
                CancelledStartEffectsWait::AbandonAfterBudget,
            ),
        ),
    )
    .await
    .expect("the start ends within its effect task budget");
    let lease = read_lease(&store);
    object_store.shutdown().await;
    StalledStart {
        started,
        has_bounded_wait: has_bounded_wait.load(Ordering::Acquire),
        lease,
    }
}

const INJECTED_REBUILD_FAILURE: &str = "injected rebuild failure";

/// What the first partition rebuild of a start under [`STALLED_START`] does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RebuildHook {
    /// Requests cancellation; the rebuild then waits, so the engine stops for shutdown.
    Cancel,
    /// Fails, then requests cancellation, which the engine sees while it releases the lease.
    FailThenCancel,
}

struct StalledStartHook {
    cancellation: watch::Sender<bool>,
    rebuild_hook: RebuildHook,
    /// Set when the start waits for its effect tasks within their budget; that wait then stalls.
    has_bounded_wait: Arc<AtomicBool>,
}

tokio::task_local! {
    /// Drives the first partition rebuild of a start and stalls its bounded effect task wait.
    static STALLED_START: StalledStartHook;
}

/// Runs the rebuild hook of a test scoped in [`STALLED_START`]; partition rebuilds call it.
///
/// Returns the injected rebuild error for [`RebuildHook::FailThenCancel`], and `Ok(())` otherwise.
pub(super) fn cancel_start_when_requested(
    partition: PartitionId,
) -> Result<(), PartitionEffectRebuildError> {
    let Ok(rebuild_hook) = STALLED_START.try_with(|hook| {
        hook.cancellation.send_replace(true);
        hook.rebuild_hook
    }) else {
        return Ok(());
    };
    match rebuild_hook {
        RebuildHook::Cancel => Ok(()),
        RebuildHook::FailThenCancel => Err(PartitionEffectRebuildError {
            partition,
            detail: INJECTED_REBUILD_FAILURE.to_owned(),
        }),
    }
}

/// Returns `stopped`, which never finishes in a test scoped in [`STALLED_START`].
pub(super) fn stall_when_requested(stopped: impl Future<Output = ()>) -> impl Future<Output = ()> {
    let is_stalled = STALLED_START
        .try_with(|hook| hook.has_bounded_wait.store(true, Ordering::Release))
        .is_ok();
    async move {
        stopped.await;
        if is_stalled {
            std::future::pending::<()>().await;
        }
    }
}

/// Reads and decodes the lease object of `NODE_ID`.
fn read_lease(store: &Store) -> NodeLease {
    let body = store
        .read_object(
            BUCKET,
            &format!("lease/{NODE_ID}"),
            &s3local::ObjectReadRequest::default(),
        )
        .expect("the lease object exists");
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut std::io::Read::take(body.file, body.length), &mut bytes)
        .expect("the lease object reads");
    NodeLease::decode(bytes.as_slice()).expect("the lease object is a NodeLease")
}

/// Stores a lease of `NODE_ID` that another process holds for the next minute.
fn put_lease_held_by_another_process(store: &Store) {
    let now_micros = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("the clock is after the Unix epoch")
        .as_micros();
    let lease = NodeLease {
        node_id: NODE_ID.to_owned(),
        incarnation: 1,
        epoch: 1,
        holder_process_id: "held-by-another-process".to_owned(),
        expires_at_unix_micros: i64::try_from(now_micros).expect("time fits i64") + 60_000_000,
        duration_micros: 60_000_000,
        version: 1,
    };
    let lease_key = format!("lease/{NODE_ID}");
    let mut writer = store
        .begin_put(BUCKET, &lease_key, ChecksumAlgorithm::Crc32)
        .expect("the lease upload starts");
    writer
        .write_all(&lease.encode_to_vec())
        .expect("the lease is written");
    let staged = writer
        .finish(&UploadChecksumExpectations::default())
        .expect("the lease upload finishes");
    store
        .commit_put(BUCKET, &lease_key, staged, PutObjectRequest::default())
        .expect("the lease is stored");
}
