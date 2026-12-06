// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! An RPC whose caller deadline passed, or whose callers all left, before a Worker was free
//! never reaches a Worker; a retry with a new request ID runs once.

use std::net::SocketAddr;
use std::time::Duration;

use dexzd_protocol::dex::{
    ChannelCondition, InvokeRpcRequest, InvokeRpcResponse, InvokeWaitForMethodResponse,
    InvokeWorkerRpcResponse, PollWorkerTask, StepOptions, Value, WaitingCondition,
    WaitingConditionType, poll_worker_task, poll_worker_task_frame,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::task::JoinHandle;

use crate::harness::{
    DevServer, ScriptedWorker, free_loopback_address, start_pull_flow, wait_for_result,
};
use crate::string_value;

const FLOW_TYPE: &str = "AbandonedRpcFlow";
const METRICS_BUDGET: Duration = Duration::from_secs(10);

/// Which InvokeRpc path the abandoned call takes.
#[derive(Clone, Copy, Debug)]
enum RpcKind {
    /// Runs in the caller's request.
    ReadOnly,
    /// Runs in a node-owned call that same-ID callers share.
    Transactional,
    /// Runs in a node-owned call that takes a free lock.
    Locked,
}

impl RpcKind {
    fn request(
        self,
        flow_id: &str,
        run_id: &str,
        request_id: &str,
        input: &str,
    ) -> InvokeRpcRequest {
        InvokeRpcRequest {
            flow_id: flow_id.to_owned(),
            run_id: run_id.to_owned(),
            rpc_name: "updateOrder".to_owned(),
            input: Some(string_value(input)),
            request_id: request_id.to_owned(),
            timeout_seconds: 60,
            is_transactional: matches!(self, Self::Transactional),
            lock_attribute_keys: match self {
                Self::Locked => vec!["status".to_owned()],
                Self::ReadOnly | Self::Transactional => Vec::new(),
            },
            ..InvokeRpcRequest::default()
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_only_rpc_past_its_caller_deadline_never_reaches_a_worker_that_frees_later() {
    assert_deadline_stops_dispatch(RpcKind::ReadOnly).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_transactional_rpc_past_its_caller_deadline_never_reaches_a_worker_that_frees_later() {
    assert_deadline_stops_dispatch(RpcKind::Transactional).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_locked_rpc_past_its_caller_deadline_never_reaches_a_worker_that_frees_later() {
    assert_deadline_stops_dispatch(RpcKind::Locked).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_only_rpc_whose_caller_disconnected_never_reaches_a_worker_that_frees_later() {
    assert_disconnect_stops_dispatch(RpcKind::ReadOnly).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_transactional_rpc_whose_caller_disconnected_never_reaches_a_worker_that_frees_later() {
    assert_disconnect_stops_dispatch(RpcKind::Transactional).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_locked_rpc_whose_caller_disconnected_never_reaches_a_worker_that_frees_later() {
    assert_disconnect_stops_dispatch(RpcKind::Locked).await;
}

/// A deadline under the 200 ms answer margin still leaves the RPC its transport window.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_rpc_with_a_deadline_under_the_answer_margin_runs_on_an_idle_worker() {
    let mut rig = BusyWorkerFlow::start("short-deadline").await;
    rig.free_worker();
    rig.join_blocker().await;
    let mut short = tonic::Request::new(rig.rpc_request(RpcKind::ReadOnly, "short", "short"));
    short.set_timeout(SHORT_CALLER_DEADLINE);
    let mut client = rig.server.flow_client();
    let call = tokio::spawn(async move { client.invoke_rpc(short).await });
    let task = rig.worker.next_task().await;
    assert_eq!(rpc_input(&task), Some(string_value("short")));
    rig.worker.reply(
        task.task_id,
        poll_worker_task_frame::Output::Rpc(InvokeWorkerRpcResponse {
            output: Some(string_value("answered")),
            ..InvokeWorkerRpcResponse::default()
        }),
    );
    let response = call
        .await
        .expect("the caller joins")
        .expect("the short-deadline RPC succeeds")
        .into_inner();
    assert_eq!(response.output, Some(string_value("answered")));
    rig.stop().await;
}

/// Under the 200 ms answer margin and over the 100 ms transport margin.
const SHORT_CALLER_DEADLINE: Duration = Duration::from_millis(195);

async fn assert_deadline_stops_dispatch(kind: RpcKind) {
    let mut rig = BusyWorkerFlow::start(&format!("deadline-{kind:?}")).await;
    let mut stale = tonic::Request::new(rig.rpc_request(kind, "stale-request", "stale"));
    stale.set_timeout(Duration::from_secs(2));
    let mut client = rig.server.flow_client();
    let caller = tokio::spawn(async move { client.invoke_rpc(stale).await });
    // The call waits in matching, not in an engine wait, when its deadline passes.
    wait_for_queued_tasks(rig.metrics, |queued| queued >= 1, kind).await;
    let status = caller
        .await
        .expect("the caller joins")
        .expect_err("no Worker is free before the caller deadline");
    assert_eq!(
        status.code(),
        tonic::Code::DeadlineExceeded,
        "{kind:?}: {status}"
    );
    wait_for_queued_tasks(rig.metrics, |queued| queued == 0, kind).await;
    rig.free_worker();
    rig.assert_retry_runs_once(kind).await;
    rig.stop().await;
}

async fn assert_disconnect_stops_dispatch(kind: RpcKind) {
    let mut rig = BusyWorkerFlow::start(&format!("disconnect-{kind:?}")).await;
    let mut client = rig.server.flow_client();
    let stale_request = rig.rpc_request(kind, "stale-request", "stale");
    let caller = tokio::spawn(async move { client.invoke_rpc(stale_request).await });
    wait_for_queued_tasks(rig.metrics, |queued| queued >= 1, kind).await;
    caller.abort();
    assert!(
        caller
            .await
            .expect_err("the caller is aborted")
            .is_cancelled(),
        "{kind:?}: the caller ends by its abort"
    );
    // The abandoned call leaves matching before any Worker is free.
    wait_for_queued_tasks(rig.metrics, |queued| queued == 0, kind).await;
    rig.free_worker();
    rig.assert_retry_runs_once(kind).await;
    rig.stop().await;
}

/// A pull Flow whose only Worker holds a read-only blocker RPC, so later RPCs wait in matching.
struct BusyWorkerFlow {
    server: DevServer,
    worker: ScriptedWorker,
    metrics: SocketAddr,
    flow_id: String,
    run_id: String,
    blocker_task_id: Option<String>,
    blocker: Option<RpcCall>,
}

type RpcCall = JoinHandle<Result<tonic::Response<InvokeRpcResponse>, tonic::Status>>;

impl BusyWorkerFlow {
    async fn start(flow_id: &str) -> Self {
        let metrics = free_loopback_address();
        // A long dispatch wait keeps an abandoned call waiting for a Worker past every check here.
        let server = DevServer::start_with_config_overrides(Some(&format!(
            "metrics:\n  listen: '{metrics}'\nmatching:\n  dispatchWait: 30s\n"
        )))
        .await;
        let mut worker = ScriptedWorker::start(server.worker_client(), FLOW_TYPE).await;
        let started = start_pull_flow(
            &mut server.flow_client(),
            flow_id,
            FLOW_TYPE,
            "WaitStep",
            string_value("idle"),
            StepOptions::default(),
        )
        .await;
        let wait_task = worker.next_task().await;
        assert!(matches!(
            wait_task.request,
            Some(poll_worker_task::Request::WaitFor(_))
        ));
        worker.reply(
            wait_task.task_id,
            wait_for_result(InvokeWaitForMethodResponse {
                waiting_condition: Some(WaitingCondition {
                    waiting_condition_type: WaitingConditionType::AllCompleted as i32,
                    channel_conditions: vec![ChannelCondition {
                        condition_id: "never".to_owned(),
                        channel_name: "never".to_owned(),
                        ..ChannelCondition::default()
                    }],
                    ..WaitingCondition::default()
                }),
                ..InvokeWaitForMethodResponse::default()
            }),
        );
        let blocker_request =
            RpcKind::ReadOnly.request(flow_id, &started.run_id, "blocker-request", "blocker");
        let mut client = server.flow_client();
        let blocker = tokio::spawn(async move { client.invoke_rpc(blocker_request).await });
        let blocker_task = worker.next_task().await;
        assert_eq!(rpc_input(&blocker_task), Some(string_value("blocker")));
        Self {
            server,
            worker,
            metrics,
            flow_id: flow_id.to_owned(),
            run_id: started.run_id,
            blocker_task_id: Some(blocker_task.task_id),
            blocker: Some(blocker),
        }
    }

    fn rpc_request(&self, kind: RpcKind, request_id: &str, input: &str) -> InvokeRpcRequest {
        kind.request(&self.flow_id, &self.run_id, request_id, input)
    }

    /// Ends the blocker RPC, which frees the Worker for the next waiting RPC.
    fn free_worker(&mut self) {
        self.worker.reply(
            self.blocker_task_id
                .take()
                .expect("the Worker is freed once"),
            poll_worker_task_frame::Output::Rpc(InvokeWorkerRpcResponse::default()),
        );
    }

    /// Asserts that the Worker's next task is a retry with a new request ID, not the stale call.
    ///
    /// Matching serves waiters in arrival order, so a stale call still waiting would come first.
    async fn assert_retry_runs_once(&mut self, kind: RpcKind) {
        self.join_blocker().await;
        let mut client = self.server.flow_client();
        let retry_request = self.rpc_request(kind, "retry-request", "retry");
        let retry = tokio::spawn(async move { client.invoke_rpc(retry_request).await });
        let task = self.worker.next_task().await;
        assert_eq!(
            rpc_input(&task),
            Some(string_value("retry")),
            "{kind:?}: the abandoned RPC reached the Worker"
        );
        self.worker.reply(
            task.task_id,
            poll_worker_task_frame::Output::Rpc(InvokeWorkerRpcResponse {
                output: Some(string_value("ran once")),
                ..InvokeWorkerRpcResponse::default()
            }),
        );
        let response = retry
            .await
            .expect("the retry caller joins")
            .expect("the retry succeeds")
            .into_inner();
        assert_eq!(response.output, Some(string_value("ran once")), "{kind:?}");
    }

    /// Waits for the freed blocker RPC to answer its caller.
    async fn join_blocker(&mut self) {
        self.blocker
            .take()
            .expect("the blocker runs once")
            .await
            .expect("the blocker caller joins")
            .expect("the blocker RPC succeeds");
    }

    async fn stop(self) {
        self.worker.stop().await;
        self.server.shutdown().await;
    }
}

fn rpc_input(task: &PollWorkerTask) -> Option<Value> {
    match &task.request {
        Some(poll_worker_task::Request::Rpc(request)) => request.input.clone(),
        other => panic!("expected an RPC task, got {other:?}"),
    }
}

/// Waits until the count of dispatches waiting for a Worker satisfies `is_expected`.
async fn wait_for_queued_tasks(
    metrics: SocketAddr,
    is_expected: impl Fn(u64) -> bool,
    kind: RpcKind,
) {
    let mut last_seen = None;
    let polled = tokio::time::timeout(METRICS_BUDGET, async {
        loop {
            last_seen = scrape_queued_tasks(metrics).await;
            if last_seen.is_some_and(&is_expected) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    polled.unwrap_or_else(|_| {
        panic!("{kind:?}: matching did not reach the expected waiting count within {METRICS_BUDGET:?}; last saw {last_seen:?}")
    });
}

/// Returns the `dexzd_matching_queued_tasks` sample, or `None` while the listener is down.
async fn scrape_queued_tasks(metrics: SocketAddr) -> Option<u64> {
    let mut stream = tokio::net::TcpStream::connect(metrics).await.ok()?;
    stream
        .write_all(b"GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .ok()?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.ok()?;
    String::from_utf8(response)
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("dexzd_matching_queued_tasks "))
        .and_then(|value| value.trim().parse().ok())
}
