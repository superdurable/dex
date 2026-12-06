// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Client connections across standby and serving phases, and calls in flight during a step down.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use dexzd_protocol::dex::admin_service_client::AdminServiceClient;
use dexzd_protocol::dex::flow_service_client::FlowServiceClient;
use dexzd_protocol::dex::step_down_active_node_response::LeaseHolderAfterStepDown;
use dexzd_protocol::dex::{
    DescribeActiveNodeRequest, GetFlowSummaryRequest, SearchFlowsRequest, StepDownActiveNodeRequest,
};
use hyper_util::rt::TokioIo;
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::task::JoinSet;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tonic::Code;
use tonic::codegen::Service;
use tonic::codegen::http::Uri;
use tonic::transport::{Channel, Endpoint};
use tonic_health::pb::HealthCheckRequest;
use tonic_health::pb::health_check_response::ServingStatus;
use tonic_health::pb::health_client::HealthClient;

use super::held_calls::{
    HELD_CALL_START_WINDOW, HeldCall, STOPPED_SERVING_REFUSAL,
    start_flow_with_hard_delete_attribute,
};
use super::node_group::NodeGroup;
use super::object_store_endpoints::ObjectStoreFault;
use super::{
    ACKNOWLEDGEMENTS_PER_PHASE, FIRST, FailoverScenario, HELD_READ_DELAY, HELD_READ_FLOW_ID,
    HOT_SLOTS, HOT_TAKEOVER_AFTER_RELEASE_BOUND, SECOND, STANDBY_BUDGET, STARTUP_BUDGET,
    TAKEOVER_BUDGET,
};
use crate::harness::free_loopback_address;
use crate::robustness::workload::Workload;

/// A standby instance's connection age, 3 s, plus its 1 s grace and a margin for a loaded host.
const STANDBY_CONNECTION_REACH_BOUND: Duration = Duration::from_secs(8);
/// A retired instance's GOAWAY after the step down answer, a reconnect, and a loaded host.
const SWITCHOVER_REACH_BOUND: Duration = Duration::from_secs(5);
/// Two standby connection ages and their grace; a serving instance must keep the connection that long.
const SERVING_CONNECTION_HOLD: Duration = Duration::from_secs(8);
const CALL_RETRY_INTERVAL: Duration = Duration::from_millis(100);
/// Readers that keep public calls in flight at the active while it steps down.
const IN_FLIGHT_READERS: usize = 16;
/// Lets every reader start reading before the step down.
const READERS_WARM_UP: Duration = Duration::from_millis(500);
/// A workload counter Flow, which every active can read.
const READ_FLOW_ID: &str = "counter-0";
const SEARCH_PAGE_SIZE: i32 = 100;
/// What a hot standby logs when it cannot open its store, such as one a stepped-down period still holds.
const STANDBY_BOOTSTRAP_RETRY: &str = "the hot standby could not bootstrap; retrying";
/// A loaded active's release after its attempt drain and a hot takeover; well under the held read.
const STEP_DOWN_SERVED_BOUND: Duration = Duration::from_millis(2500);
/// The default `standby.stepDownHoldOff`.
const STEP_DOWN_HOLD_OFF: Duration = Duration::from_secs(5);
/// What a serving process answers to a step down that reached one of its standby instances.
const STANDBY_INSTANCE_REFUSAL: &str = "the call reached a standby connection that closes soon";
/// A refusal needs no lease read or write.
const STANDBY_INSTANCE_REFUSAL_BOUND: Duration = Duration::from_secs(1);
/// Well inside the 250 ms before a retired standby instance sends GOAWAY.
const TAKEOVER_POLL_INTERVAL: Duration = Duration::from_millis(5);
/// What a public call answers on a serving instance whose period stepped down.
const STEPPED_DOWN_REFUSAL: &str = "this server process stepped down";
/// The 250 ms answer grace before a retired instance's GOAWAY, plus a loaded host.
const RETIRED_CONNECTION_CLOSE_BOUND: Duration = Duration::from_secs(5);
/// How long Watch calls on the retired instance are read after a new connection reads SERVING.
const WATCH_OBSERVATION_WINDOW: Duration = Duration::from_secs(1);
const READINESS_NAMES: [&str; 3] = ["", "dex.FlowService", "dex.WorkerTaskService"];

/// A client whose first connection lands on a standby reaches the active, and later its successor.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_connected_to_a_standby_reconnects_to_the_active() {
    let mut scenario = FailoverScenario::start("standby-connection", &HOT_SLOTS).await;
    let group = &mut scenario.group;
    group
        .wait_for_progress(&scenario.workload, ACKNOWLEDGEMENTS_PER_PHASE)
        .await;
    group.wait_for_hot_standby(SECOND, STANDBY_BUDGET).await;
    let dials = Arc::new(AtomicUsize::new(0));
    let mut client = FlowServiceClient::new(stale_endpoint_channel(
        group.api_address(SECOND),
        group.router_address(),
        dials.clone(),
    ));
    let refused = client
        .get_flow_summary(summary_request())
        .await
        .expect_err("a standby refuses public calls");
    assert_eq!(refused.code(), Code::Unavailable, "{refused}");
    let reached_active_after = wait_until_served(&mut client, STANDBY_CONNECTION_REACH_BOUND).await;
    let dials_at_the_active = dials.load(Ordering::SeqCst);
    assert_eq!(
        dials_at_the_active, 2,
        "one aged standby connection, then the active"
    );
    keep_calling(&mut client, SERVING_CONNECTION_HOLD).await;
    assert_eq!(
        dials.load(Ordering::SeqCst),
        dials_at_the_active,
        "a serving instance must not age its connections"
    );
    let stepped_down_at = scenario.start_timers_spanning_the_failure().await;
    let group = &mut scenario.group;
    let outcome = group
        .step_down_active(None, None)
        .await
        .expect("the active steps down");
    assert!(
        matches!(
            outcome.lease_holder_after_step_down,
            Some(LeaseHolderAfterStepDown::TakenOverByAnotherProcess(_))
        ),
        "{outcome:?}"
    );
    assert_eq!(
        group.wait_for_takeover(FIRST, TAKEOVER_BUDGET).await,
        SECOND
    );
    let reached_successor_after = wait_until_served(&mut client, SWITCHOVER_REACH_BOUND).await;
    scenario
        .finish(
            "a_client_connected_to_a_standby_reconnects_to_the_active",
            stepped_down_at,
            format!(
                "reached the active {reached_active_after:?} after a standby refused it, and the successor {reached_successor_after:?} after the takeover; {} dials",
                dials.load(Ordering::SeqCst)
            ),
        )
        .await;
}

/// A step down while public calls run at the active still leaves it a hot standby.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn step_down_with_calls_in_flight_leaves_a_hot_standby() {
    let mut scenario = FailoverScenario::start("step-down-in-flight", &HOT_SLOTS).await;
    let group = &mut scenario.group;
    group
        .wait_for_progress(&scenario.workload, ACKNOWLEDGEMENTS_PER_PHASE)
        .await;
    start_flow_with_hard_delete_attribute(group.router_channel(), HELD_READ_FLOW_ID).await;
    let stop_reading = CancellationToken::new();
    let readers = start_readers(group.api_address(FIRST), &stop_reading);
    tokio::time::sleep(READERS_WARM_UP).await;
    group
        .object_store(FIRST)
        .inject(ObjectStoreFault::HardDeleteLatency(HELD_READ_DELAY))
        .await;
    // Open when the step down starts, it must delay neither the handover nor the reopened store.
    let held_read =
        HeldCall::read_hard_delete_attribute(group.api_address(FIRST), HELD_READ_FLOW_ID);
    tokio::time::sleep(HELD_CALL_START_WINDOW).await;
    let stepped_down_at = scenario.start_timers_spanning_the_failure().await;
    let group = &mut scenario.group;
    group
        .step_down_active(None, None)
        .await
        .expect("the active steps down");
    assert_eq!(
        group.wait_for_takeover(FIRST, TAKEOVER_BUDGET).await,
        SECOND
    );
    let served_after = stepped_down_at.elapsed();
    // The active first drains running Step attempts; an open read must not delay what follows.
    let served_after_drain = group
        .attempt_drain_ended_at(FIRST, stepped_down_at)
        .elapsed();
    let (held_answer, _) = held_read.finish().await;
    assert!(
        served_after_drain <= STEP_DOWN_SERVED_BOUND,
        "an open read held up the handover: served {served_after_drain:?} after the attempt drain"
    );
    let refusal = held_answer.expect_err("the step down ends a read still open at the release");
    assert_eq!(refusal.code(), Code::Unavailable, "{refusal}");
    // Only the stopping period answers so; the read was therefore open at the release.
    assert!(
        refusal.message().contains(STOPPED_SERVING_REFUSAL),
        "the read must stay open until the step down ends it, or it proves nothing: {refusal}"
    );
    let hot_after = group.wait_for_hot_standby(FIRST, STANDBY_BUDGET).await;
    group.object_store(FIRST).clear_faults().await;
    let log = group.process_log(FIRST);
    assert!(
        !log.contains(STANDBY_BOOTSTRAP_RETRY),
        "the standby found the stepped-down store still open:\n{log}"
    );
    stop_reading.cancel();
    let reads = collect_reads(readers).await;
    assert!(reads > 0, "the readers read before the step down");
    scenario
        .finish(
            "step_down_with_calls_in_flight_leaves_a_hot_standby",
            stepped_down_at,
            format!(
                "served {served_after:?} after the step down, {served_after_drain:?} after the drain; hot again {hot_after:?} after the takeover; {reads} reads answered"
            ),
        )
        .await;
}

/// A step down on a retiring standby instance's connection right after a takeover gets an answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn step_down_through_a_retiring_standby_instance_is_answered() {
    let mut scenario = FailoverScenario::start("standby-instance-step-down", &HOT_SLOTS).await;
    // A step down that misses the window waits for the first process's hold-off.
    scenario.expect_takeovers_after_release_within(
        Duration::ZERO,
        STEP_DOWN_HOLD_OFF + HOT_TAKEOVER_AFTER_RELEASE_BOUND,
    );
    let group = &mut scenario.group;
    group
        .wait_for_progress(&scenario.workload, ACKNOWLEDGEMENTS_PER_PHASE)
        .await;
    group.wait_for_hot_standby(SECOND, STANDBY_BUDGET).await;
    let stepped_down_at = scenario.start_timers_spanning_the_failure().await;
    let group = &mut scenario.group;
    // Opened just before the step down, so the takeover comes well within its 3 s age.
    let standby_channel = Channel::from_shared(format!("http://{}", group.api_address(SECOND)))
        .expect("the slot address is a valid URI")
        .connect()
        .await
        .expect("the standby accepts a connection");
    let connected_at = Instant::now();
    let mut standby_admin = AdminServiceClient::new(standby_channel);
    let not_active = standby_admin
        .describe_active_node(DescribeActiveNodeRequest {})
        .await
        .expect_err("a standby describes no active node");
    assert_eq!(not_active.code(), Code::FailedPrecondition, "{not_active}");
    group.note_possible_release();
    // The first answer waits for a lease read; the retiring instance's window may close by then.
    let mut router_admin = AdminServiceClient::new(group.router_channel());
    let first_step_down = tokio::spawn(async move {
        router_admin
            .step_down_active_node(StepDownActiveNodeRequest::default())
            .await
    });
    // The lifecycle describes itself as soon as it serves, right after it retires the standby instance.
    let described_at = Instant::now();
    loop {
        match standby_admin
            .describe_active_node(DescribeActiveNodeRequest {})
            .await
        {
            Ok(_) => break,
            // The replaced standby instance closes at once; a describe that races its GOAWAY retries.
            Err(status) => assert!(
                (status.code() == Code::FailedPrecondition || is_transport_failure(&status))
                    && described_at.elapsed() < TAKEOVER_BUDGET,
                "the standby never took over: {status}"
            ),
        }
        tokio::time::sleep(TAKEOVER_POLL_INTERVAL).await;
    }
    let sent_at = Instant::now();
    let connected_for = sent_at - connected_at;
    let answer = standby_admin
        .step_down_active_node(StepDownActiveNodeRequest::default())
        .await;
    let answered_after = sent_at.elapsed();
    first_step_down
        .await
        .expect("the first step down task does not panic")
        .expect("the first active steps down");
    // A call that misses the retiring instance, which closes at once, steps down through the serving instance.
    let path = match answer {
        Err(status)
            if status.code() == Code::FailedPrecondition
                && status.message().contains(STANDBY_INSTANCE_REFUSAL) =>
        {
            assert!(
                answered_after <= STANDBY_INSTANCE_REFUSAL_BOUND,
                "the refusal took {answered_after:?}"
            );
            assert_eq!(
                group.wait_for_takeover(FIRST, TAKEOVER_BUDGET).await,
                SECOND,
                "the refused step down changed nothing"
            );
            "refused on the retiring standby instance"
        }
        Ok(outcome) => {
            assert!(
                matches!(
                    outcome.get_ref().lease_holder_after_step_down,
                    Some(LeaseHolderAfterStepDown::TakenOverByAnotherProcess(_))
                ),
                "{outcome:?}"
            );
            // Stepped down within milliseconds of serving, it may serve too briefly for the router.
            group.note_serving_period(SECOND);
            assert_eq!(
                group.wait_for_takeover(SECOND, TAKEOVER_BUDGET).await,
                FIRST
            );
            group.wait_for_hot_standby(SECOND, STANDBY_BUDGET).await;
            "stepped down through the serving instance"
        }
        Err(status) => panic!("the step down answer was lost after {answered_after:?}: {status}"),
    };
    scenario
        .finish(
            "step_down_through_a_retiring_standby_instance_is_answered",
            stepped_down_at,
            format!(
                "the step down {path} after {answered_after:?}, sent {connected_for:?} after the connection opened"
            ),
        )
        .await;
}

/// P9, no standby: a connection to the stepped-down instance never reads SERVING after the take-back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stepped_down_instance_stays_not_serving_after_a_take_back() {
    let directory = TempDir::new().expect("a temporary test directory can be created");
    let workload = Workload::new();
    let [first, _] = HOT_SLOTS;
    let mut group = NodeGroup::start(directory.path(), &workload, &[first]).await;
    group.spawn(FIRST);
    assert_eq!(group.wait_for_serving(STARTUP_BUDGET).await, FIRST);
    // Redials fail, so every probe stays on the stepped-down instance's connection.
    let channel = stale_endpoint_channel(
        group.api_address(FIRST),
        free_loopback_address(),
        Arc::new(AtomicUsize::new(0)),
    );
    let mut health = HealthClient::new(channel.clone());
    assert_eq!(
        readiness(&mut health, "")
            .await
            .expect("the serving instance answers a readiness check"),
        ServingStatus::Serving,
        "the serving instance is ready before the step down"
    );
    let mut watches = Vec::new();
    for service_name in READINESS_NAMES {
        let mut stream = health
            .watch(HealthCheckRequest {
                service: service_name.to_owned(),
            })
            .await
            .expect("the serving instance accepts a readiness Watch")
            .into_inner();
        assert_eq!(
            next_watch_status(&mut stream, service_name).await,
            Some(ServingStatus::Serving as i32),
            "a Watch of {service_name:?} starts SERVING on the serving instance"
        );
        watches.push((service_name, stream));
    }
    let stepped_down = CancellationToken::new();
    let taken_back = CancellationToken::new();
    let probing = tokio::spawn(probe_readiness_across_a_step_down(
        health,
        FlowServiceClient::new(channel),
        stepped_down.clone(),
        taken_back.clone(),
    ));
    let take_back_seen = tokio::spawn(note_take_back_on_new_connections(
        group.api_address(FIRST),
        stepped_down,
        taken_back,
    ));
    let outcome = group
        .step_down_active(None, None)
        .await
        .expect("the active steps down");
    assert!(
        matches!(
            outcome.lease_holder_after_step_down,
            Some(LeaseHolderAfterStepDown::TakenBackByThisProcess(_))
        ),
        "without a standby the process takes the lease back: {outcome:?}"
    );
    assert_eq!(group.wait_for_serving(TAKEOVER_BUDGET).await, FIRST);
    // The old instance closes its connection about 250 ms after the step down answer.
    let probe = match tokio::time::timeout(RETIRED_CONNECTION_CLOSE_BOUND, probing).await {
        Ok(probe) => probe.expect("the probe does not panic"),
        Err(_) => panic!("the stepped-down instance kept its connection open"),
    };
    tokio::time::timeout(RETIRED_CONNECTION_CLOSE_BOUND, take_back_seen)
        .await
        .expect("a new connection reads SERVING after the take-back")
        .expect("the take-back observer does not panic");
    assert!(
        probe.stepped_down_answers > 0
            && probe.serving_after_step_down == 0
            && probe.pairs_after_take_back > 0,
        "readiness on the stepped-down instance must stay NOT_SERVING after the take-back while \
         its public calls answer stepped down: {probe:?}"
    );
    let mut later_statuses = JoinSet::new();
    for (service_name, mut stream) in watches {
        assert_eq!(
            next_watch_status(&mut stream, service_name).await,
            Some(ServingStatus::NotServing as i32),
            "a Watch of {service_name:?} reports NOT_SERVING after the step down"
        );
        later_statuses.spawn(async move {
            while let Ok(Some(response)) = stream.message().await {
                assert_ne!(
                    response.status,
                    ServingStatus::Serving as i32,
                    "a Watch of {service_name:?} on the stepped-down instance reported SERVING"
                );
            }
        });
    }
    // The retired instance keeps its open Watch calls past this window; SERVING would arrive in it.
    let watched = tokio::time::timeout(WATCH_OBSERVATION_WINDOW, async {
        while let Some(read) = later_statuses.join_next().await {
            read.expect("no Watch on the stepped-down instance reports SERVING");
        }
    });
    if watched.await.is_err() {
        later_statuses.shutdown().await;
    }
    group.finish().await;
}

/// Returns the next status of `stream`, or `None` when it ended.
async fn next_watch_status(
    stream: &mut tonic::Streaming<tonic_health::pb::HealthCheckResponse>,
    service_name: &str,
) -> Option<i32> {
    tokio::time::timeout(RETIRED_CONNECTION_CLOSE_BOUND, stream.message())
        .await
        .unwrap_or_else(|_| panic!("a Watch of {service_name:?} sent no status"))
        .unwrap_or_else(|status| panic!("a Watch of {service_name:?} failed: {status}"))
        .map(|response| response.status)
}

/// What readiness and public calls answered on one connection across a step down.
#[derive(Debug, Default)]
struct StepDownProbe {
    stepped_down_answers: usize,
    /// Readiness checks that answered SERVING after a public call answered stepped down.
    serving_after_step_down: usize,
    /// Rounds begun after a new connection read SERVING whose public call answered stepped down.
    pairs_after_take_back: usize,
}

/// Alternates checks of every readiness name with public reads on one connection until it closes.
async fn probe_readiness_across_a_step_down(
    mut health: HealthClient<Channel>,
    mut flows: FlowServiceClient<Channel>,
    stepped_down: CancellationToken,
    taken_back: CancellationToken,
) -> StepDownProbe {
    let mut probe = StepDownProbe::default();
    loop {
        let is_after_take_back = taken_back.is_cancelled();
        for service_name in READINESS_NAMES {
            let status = match readiness(&mut health, service_name).await {
                Ok(status) => status,
                Err(status) if is_transport_failure(&status) => return probe,
                Err(status) => panic!("a readiness check failed: {status}"),
            };
            if probe.stepped_down_answers > 0 && status == ServingStatus::Serving {
                probe.serving_after_step_down += 1;
            }
        }
        match flows.get_flow_summary(summary_request()).await {
            Err(status) if status.message().contains(STEPPED_DOWN_REFUSAL) => {
                probe.stepped_down_answers += 1;
                probe.pairs_after_take_back += usize::from(is_after_take_back);
                stepped_down.cancel();
            }
            Err(status) if is_transport_failure(&status) => return probe,
            _ => {}
        }
        tokio::time::sleep(TAKEOVER_POLL_INTERVAL).await;
    }
}

/// Once the old instance stepped down, reads readiness on new connections until one answers SERVING.
async fn note_take_back_on_new_connections(
    address: SocketAddr,
    stepped_down: CancellationToken,
    taken_back: CancellationToken,
) {
    stepped_down.cancelled().await;
    loop {
        let connected = Channel::from_shared(format!("http://{address}"))
            .expect("the slot address is a valid URI")
            .connect()
            .await;
        if let Ok(channel) = connected
            && matches!(
                readiness(&mut HealthClient::new(channel), "").await,
                Ok(ServingStatus::Serving)
            )
        {
            taken_back.cancel();
            return;
        }
        tokio::time::sleep(TAKEOVER_POLL_INTERVAL).await;
    }
}

/// Returns the status of `service_name` on `health`'s connection.
async fn readiness(
    health: &mut HealthClient<Channel>,
    service_name: &str,
) -> Result<ServingStatus, tonic::Status> {
    let response = health
        .check(HealthCheckRequest {
            service: service_name.to_owned(),
        })
        .await?;
    Ok(ServingStatus::try_from(response.into_inner().status)
        .expect("the health service answers a known status"))
}

/// Dials `first` once, like a client handed a stale endpoint, then `later` on every reconnect.
#[derive(Clone)]
struct StaleEndpointConnector {
    first: SocketAddr,
    later: SocketAddr,
    dials: Arc<AtomicUsize>,
}

impl Service<Uri> for StaleEndpointConnector {
    type Response = TokioIo<TcpStream>;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _context: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, _uri: Uri) -> Self::Future {
        let address = if self.dials.fetch_add(1, Ordering::SeqCst) == 0 {
            self.first
        } else {
            self.later
        };
        Box::pin(async move { TcpStream::connect(address).await.map(TokioIo::new) })
    }
}

fn stale_endpoint_channel(
    first: SocketAddr,
    later: SocketAddr,
    dials: Arc<AtomicUsize>,
) -> Channel {
    Endpoint::from_static("http://stale-endpoint.test").connect_with_connector_lazy(
        StaleEndpointConnector {
            first,
            later,
            dials,
        },
    )
}

/// Retries a read until an active answers it; returns how long that took.
async fn wait_until_served(client: &mut FlowServiceClient<Channel>, bound: Duration) -> Duration {
    let started = Instant::now();
    loop {
        match client.get_flow_summary(summary_request()).await {
            Ok(_) => return started.elapsed(),
            Err(status) => assert!(
                started.elapsed() < bound,
                "no active answered within {bound:?}; last answer: {status}"
            ),
        }
        tokio::time::sleep(CALL_RETRY_INTERVAL).await;
    }
}

/// Reads for `duration`; every read must succeed on the current connection.
async fn keep_calling(client: &mut FlowServiceClient<Channel>, duration: Duration) {
    let started = Instant::now();
    while started.elapsed() < duration {
        client
            .get_flow_summary(summary_request())
            .await
            .expect("the active keeps answering");
        tokio::time::sleep(CALL_RETRY_INTERVAL).await;
    }
}

/// Starts readers straight to `address`: summaries, and searches that hold a store view; each counts answers.
fn start_readers(address: SocketAddr, stop_reading: &CancellationToken) -> JoinSet<usize> {
    let mut readers = JoinSet::new();
    for _ in 0..IN_FLIGHT_READERS {
        let stop_reading = stop_reading.clone();
        readers.spawn(async move {
            let channel = Channel::from_shared(format!("http://{address}"))
                .expect("the slot address is a valid URI")
                .connect_lazy();
            let mut client = FlowServiceClient::new(channel);
            let mut summary_client = client.clone();
            let mut answered = 0;
            while !stop_reading.is_cancelled() {
                let (summary, search) = tokio::join!(
                    summary_client.get_flow_summary(summary_request()),
                    client.search_flows(SearchFlowsRequest {
                        page_size: SEARCH_PAGE_SIZE,
                        ..SearchFlowsRequest::default()
                    }),
                );
                // Reads fail once the active steps down; only answered ones count.
                if summary.is_ok() && search.is_ok() {
                    answered += 1;
                } else {
                    tokio::time::sleep(CALL_RETRY_INTERVAL).await;
                }
            }
            answered
        });
    }
    readers
}

async fn collect_reads(mut readers: JoinSet<usize>) -> usize {
    let mut reads = 0;
    while let Some(answered) = readers.join_next().await {
        reads += answered.expect("a reader does not panic");
    }
    reads
}

/// Returns whether the connection, not the server, failed the call, as when it raced a GOAWAY.
fn is_transport_failure(status: &tonic::Status) -> bool {
    std::error::Error::source(status).is_some_and(|source| source.is::<tonic::transport::Error>())
}

fn summary_request() -> GetFlowSummaryRequest {
    GetFlowSummaryRequest {
        flow_id: READ_FLOW_ID.to_owned(),
        run_id: String::new(),
    }
}
