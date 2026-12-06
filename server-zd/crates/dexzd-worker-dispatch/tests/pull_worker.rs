// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use dexzd_clock::SystemWallClock;
use dexzd_cluster_metadata::LeaseValidityDeadline;
use dexzd_keyspace::PartitionId;
use dexzd_metrics::NodeMetrics;
use dexzd_protocol::dex::{
    self, DispatchTaskErrorReason, InvokeExecuteMethodOutput, InvokeExecuteMethodRequest,
    InvokeWaitForMethodOutput, InvokeWaitForMethodRequest, InvokeWaitForMethodResponse,
    InvokeWorkerRpcRequest, PollWorkerTaskFrame, PollWorkerTaskRegister, PollWorkerTaskReject,
    PollWorkerTaskRejectReason, PollWorkerTaskRequest, PollWorkerTaskResponse, StepMethodHeartbeat,
    StepStreamWrite, Value, WorkerErrorResponse, poll_worker_task, poll_worker_task_frame,
    poll_worker_task_request, poll_worker_task_response,
    worker_task_service_client::WorkerTaskServiceClient,
    worker_task_service_server::WorkerTaskServiceServer,
};
use dexzd_worker_dispatch::{
    DispatchEvent, DispatchOutcome, DispatchRequest, DispatchTaskPayload, MatchingConfig,
    ReservedStepStream, StepStreamRequest, StepStreamReservation, StepTaskEvent, WorkerDispatch,
};
use hyper_util::rt::TokioIo;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream, UnboundedReceiverStream};
use tonic::codegen::Service;
use tonic::codegen::http::Uri;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::{Code, Request, Streaming};

struct TestServer {
    channel: Channel,
    task: JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct TestWorker {
    sender: mpsc::UnboundedSender<PollWorkerTaskRequest>,
    stream: Streaming<PollWorkerTaskResponse>,
}

impl TestWorker {
    async fn next(&mut self) -> PollWorkerTaskResponse {
        tokio::time::timeout(Duration::from_secs(3), self.stream.message())
            .await
            .expect("test operation succeeds")
            .expect("test operation succeeds")
            .expect("test operation succeeds")
    }

    fn send(&self, frame: poll_worker_task_request::Frame) {
        self.sender
            .send(PollWorkerTaskRequest { frame: Some(frame) })
            .expect("test operation succeeds");
    }
}

async fn start_server(dispatch: WorkerDispatch, tenant_id: u64) -> TestServer {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("test operation succeeds");
    let address = listener.local_addr().expect("test operation succeeds");
    let task = tokio::spawn(async move {
        Server::builder()
            .add_service(WorkerTaskServiceServer::new(
                dispatch.service_for_tenant(tenant_id),
            ))
            .serve_with_incoming(TcpListenerStream::new(listener))
            .await
            .expect("test operation succeeds");
    });
    let channel = Channel::from_shared(format!("http://{address}"))
        .expect("test operation succeeds")
        .connect()
        .await
        .expect("test operation succeeds");
    TestServer { channel, task }
}

fn dispatch_with_config(config: MatchingConfig) -> WorkerDispatch {
    WorkerDispatch::new(config, Arc::new(SystemWallClock))
}

fn registration(queue: &str, worker_id: &str) -> PollWorkerTaskRegister {
    PollWorkerTaskRegister {
        queue: queue.to_owned(),
        app_worker_id: worker_id.to_owned(),
        flow_types: vec!["Flow".to_owned()],
        ..Default::default()
    }
}

async fn register_worker(channel: &Channel, registration: PollWorkerTaskRegister) -> TestWorker {
    let (sender, receiver) = mpsc::unbounded_channel();
    sender
        .send(PollWorkerTaskRequest {
            frame: Some(poll_worker_task_request::Frame::Register(registration)),
        })
        .expect("test operation succeeds");
    let mut client = WorkerTaskServiceClient::new(channel.clone());
    let response = client
        .poll_worker_task(Request::new(UnboundedReceiverStream::new(receiver)))
        .await
        .expect("test operation succeeds");
    let mut worker = TestWorker {
        sender,
        stream: response.into_inner(),
    };
    assert!(
        matches!(worker.next().await.frame, Some(poll_worker_task_response::Frame::Registered(registered)) if registered.supports_unknown_name_rejection)
    );
    worker
}

fn request(tenant_id: u64, flow_id: &str) -> DispatchRequest {
    DispatchRequest {
        tenant_id,
        flow_id: flow_id.to_owned(),
        flow_type: "Flow".to_owned(),
        task_queue: String::new(),
        sticky_app_worker_id: None,
        payload: Arc::new(DispatchTaskPayload::WaitFor(InvokeWaitForMethodRequest {
            flow_type: "Flow".to_owned(),
            step_type: "WorkStep".to_owned(),
            ..Default::default()
        })),
        deadline: SystemTime::now() + Duration::from_secs(10),
        sticky_wait: None,
        dispatch_wait: Some(Duration::from_millis(400)),
        partition: None,
        caller_hand_out_by: None,
        caller_gate: None,
        hand_out_record: None,
    }
}

fn heartbeat(task_id: &str) -> PollWorkerTaskRequest {
    PollWorkerTaskRequest {
        frame: Some(poll_worker_task_request::Frame::TaskFrame(
            PollWorkerTaskFrame {
                task_id: task_id.to_owned(),
                output: Some(poll_worker_task_frame::Output::WaitFor(
                    InvokeWaitForMethodOutput {
                        output: Some(dex::invoke_wait_for_method_output::Output::Heartbeat(
                            StepMethodHeartbeat::default(),
                        )),
                    },
                )),
            },
        )),
    }
}

fn result(task_id: &str) -> PollWorkerTaskRequest {
    PollWorkerTaskRequest {
        frame: Some(poll_worker_task_request::Frame::TaskFrame(
            PollWorkerTaskFrame {
                task_id: task_id.to_owned(),
                output: Some(poll_worker_task_frame::Output::WaitFor(
                    InvokeWaitForMethodOutput {
                        output: Some(dex::invoke_wait_for_method_output::Output::Result(
                            InvokeWaitForMethodResponse::default(),
                        )),
                    },
                )),
            },
        )),
    }
}

async fn task_id(worker: &mut TestWorker) -> String {
    match worker.next().await.frame.expect("test operation succeeds") {
        poll_worker_task_response::Frame::Task(task) => task.task_id,
        other => panic!("expected task, got {other:?}"),
    }
}

async fn completed(handle: &mut dexzd_worker_dispatch::DispatchHandle) -> DispatchOutcome {
    loop {
        match tokio::time::timeout(Duration::from_secs(3), handle.next())
            .await
            .expect("test operation succeeds")
            .expect("test operation succeeds")
        {
            DispatchEvent::Completed(outcome) => return outcome,
            DispatchEvent::Output(_)
            | DispatchEvent::Assigned { .. }
            | DispatchEvent::Unassigned => {}
        }
    }
}

async fn next_event(handle: &mut dexzd_worker_dispatch::DispatchHandle) -> DispatchEvent {
    tokio::time::timeout(Duration::from_secs(3), handle.next())
        .await
        .expect("an event arrives")
        .expect("the dispatch has another event")
}

fn is_assigned_to(event: &DispatchEvent, worker_id: &str) -> bool {
    matches!(event, DispatchEvent::Assigned { app_worker_id } if app_worker_id == worker_id)
}

#[tokio::test]
async fn registration_validates_every_field_and_first_frame() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch, 0).await;
    let mut invalid = vec![
        registration("Flow", ""),
        registration("Flow", &"w".repeat(129)),
        registration("Flow", "bad/id"),
        registration("", "worker"),
        registration(&"q".repeat(257), "worker"),
        registration("Other", "worker"),
    ];
    let mut too_many = registration("Flow", "worker");
    too_many.flow_types = vec!["Flow".to_owned(); 257];
    invalid.push(too_many);
    let mut too_long = registration("Flow", "worker");
    too_long.flow_types.push("F".repeat(257));
    invalid.push(too_long);
    for candidate in invalid {
        let (sender, receiver) = mpsc::unbounded_channel();
        sender
            .send(PollWorkerTaskRequest {
                frame: Some(poll_worker_task_request::Frame::Register(candidate)),
            })
            .expect("test operation succeeds");
        let mut client = WorkerTaskServiceClient::new(server.channel.clone());
        let error = client
            .poll_worker_task(Request::new(UnboundedReceiverStream::new(receiver)))
            .await
            .expect_err("registration must fail");
        assert_eq!(error.code(), Code::InvalidArgument);
    }
    let (sender, receiver) = mpsc::unbounded_channel();
    sender
        .send(PollWorkerTaskRequest {
            frame: Some(poll_worker_task_request::Frame::Pong(Default::default())),
        })
        .expect("test operation succeeds");
    let mut client = WorkerTaskServiceClient::new(server.channel.clone());
    let error = client
        .poll_worker_task(Request::new(UnboundedReceiverStream::new(receiver)))
        .await
        .expect_err("registration must fail");
    assert_eq!(error.code(), Code::InvalidArgument);
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    worker.send(poll_worker_task_request::Frame::Register(registration(
        "Flow", "worker",
    )));
    let error = worker
        .stream
        .message()
        .await
        .expect_err("registration must fail");
    assert_eq!(error.code(), Code::InvalidArgument);
}

#[tokio::test]
async fn dispatch_relays_heartbeats_stream_writes_and_result_in_order() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut handle = dispatch
        .dispatch(request(0, "flow-a"))
        .expect("test operation succeeds");
    let assigned = task_id(&mut worker).await;
    assert_eq!(
        uuid::Uuid::parse_str(&assigned)
            .expect("test operation succeeds")
            .get_version_num(),
        7
    );
    worker
        .sender
        .send(heartbeat("wrong-task"))
        .expect("test operation succeeds");
    worker
        .sender
        .send(heartbeat(&assigned))
        .expect("test operation succeeds");
    worker.send(poll_worker_task_request::Frame::TaskFrame(
        PollWorkerTaskFrame {
            task_id: assigned.clone(),
            output: Some(poll_worker_task_frame::Output::WaitFor(
                InvokeWaitForMethodOutput {
                    output: Some(dex::invoke_wait_for_method_output::Output::Heartbeat(
                        StepMethodHeartbeat {
                            value: Some(Value::default()),
                        },
                    )),
                },
            )),
        },
    ));
    worker.send(poll_worker_task_request::Frame::TaskFrame(
        PollWorkerTaskFrame {
            task_id: assigned.clone(),
            output: Some(poll_worker_task_frame::Output::WaitFor(
                InvokeWaitForMethodOutput {
                    output: Some(dex::invoke_wait_for_method_output::Output::StreamWrite(
                        StepStreamWrite {
                            stream_name: "events".to_owned(),
                            ..Default::default()
                        },
                    )),
                },
            )),
        },
    ));
    worker
        .sender
        .send(result(&assigned))
        .expect("test operation succeeds");
    assert!(is_assigned_to(&next_event(&mut handle).await, "worker"));
    assert!(matches!(
        handle.next().await,
        Some(DispatchEvent::Output(PollWorkerTaskFrame {
            output: Some(poll_worker_task_frame::Output::WaitFor(
                InvokeWaitForMethodOutput {
                    output: Some(dex::invoke_wait_for_method_output::Output::Heartbeat(_))
                }
            )),
            ..
        }))
    ));
    assert!(matches!(
        handle.next().await,
        Some(DispatchEvent::Output(PollWorkerTaskFrame {
            output: Some(poll_worker_task_frame::Output::WaitFor(
                InvokeWaitForMethodOutput {
                    output: Some(dex::invoke_wait_for_method_output::Output::Heartbeat(
                        StepMethodHeartbeat { value: Some(_) }
                    ))
                }
            )),
            ..
        }))
    ));
    assert!(matches!(
        handle.next().await,
        Some(DispatchEvent::Output(PollWorkerTaskFrame {
            output: Some(poll_worker_task_frame::Output::WaitFor(
                InvokeWaitForMethodOutput {
                    output: Some(dex::invoke_wait_for_method_output::Output::StreamWrite(_))
                }
            )),
            ..
        }))
    ));
    assert!(
        matches!(completed(&mut handle).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "worker")
    );
    assert!(handle.next().await.is_none());
}

#[tokio::test]
async fn sticky_worker_is_preferred_and_missing_sticky_queue_falls_back() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut flow_worker =
        register_worker(&server.channel, registration("Flow", "flow-worker")).await;
    let mut sticky_worker = register_worker(
        &server.channel,
        registration("sticky-worker", "sticky-worker"),
    )
    .await;
    let mut first = request(0, "flow-sticky");
    first.sticky_app_worker_id = Some("sticky-worker".to_owned());
    let mut first_handle = dispatch.dispatch(first).expect("test operation succeeds");
    let sticky_task = task_id(&mut sticky_worker).await;
    sticky_worker
        .sender
        .send(result(&sticky_task))
        .expect("test operation succeeds");
    assert!(
        matches!(completed(&mut first_handle).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "sticky-worker")
    );
    let mut second = request(0, "flow-fallback");
    second.sticky_app_worker_id = Some("absent-worker".to_owned());
    let mut second_handle = dispatch.dispatch(second).expect("test operation succeeds");
    let fallback_task = task_id(&mut flow_worker).await;
    flow_worker
        .sender
        .send(result(&fallback_task))
        .expect("test operation succeeds");
    assert!(
        matches!(completed(&mut second_handle).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "flow-worker")
    );
}

#[tokio::test]
async fn capacity_rejection_backs_off_and_unknown_name_excludes_worker_id() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut capacity_request = request(0, "capacity");
    capacity_request.dispatch_wait = Some(Duration::from_millis(1_400));
    let mut handle = dispatch
        .dispatch(capacity_request)
        .expect("test operation succeeds");
    let first = task_id(&mut worker).await;
    let rejected_at = Instant::now();
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: first,
            reason: PollWorkerTaskRejectReason::NoCapacity as i32,
        },
    ));
    let second = task_id(&mut worker).await;
    assert!(rejected_at.elapsed() >= Duration::from_millis(290));
    let rejected_again_at = Instant::now();
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: second.clone(),
            reason: PollWorkerTaskRejectReason::NoCapacity as i32,
        },
    ));
    let third = task_id(&mut worker).await;
    assert_eq!(second, third);
    assert!(rejected_again_at.elapsed() >= Duration::from_millis(590));
    worker
        .sender
        .send(result(&third))
        .expect("test operation succeeds");
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    let mut same_worker_stream =
        register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut missing = request(0, "missing");
    missing.dispatch_wait = Some(Duration::from_millis(50));
    let mut missing_handle = dispatch.dispatch(missing).expect("test operation succeeds");
    let missing_task = task_id(&mut worker).await;
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: missing_task,
            reason: PollWorkerTaskRejectReason::UnknownStep as i32,
        },
    ));
    assert!(matches!(
        completed(&mut missing_handle).await,
        DispatchOutcome::DispatchError {
            reason: DispatchTaskErrorReason::UnknownName,
            ..
        }
    ));
    assert!(
        tokio::time::timeout(
            Duration::from_millis(30),
            same_worker_stream.stream.message()
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn capacity_rejection_without_an_accepting_worker_returns_no_worker_available() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut short = request(0, "full-worker");
    short.dispatch_wait = Some(Duration::from_millis(100));
    let mut handle = dispatch.dispatch(short).expect("dispatch starts");
    let assigned = task_id(&mut worker).await;
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: assigned,
            reason: PollWorkerTaskRejectReason::NoCapacity as i32,
        },
    ));
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::DispatchError {
            reason: DispatchTaskErrorReason::NoWorkerAvailable,
            ..
        }
    ));
}

#[tokio::test]
async fn disconnect_replays_before_output_and_fails_after_output() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut first = register_worker(&server.channel, registration("Flow", "first")).await;
    let mut second = register_worker(&server.channel, registration("Flow", "second")).await;
    let mut handle = dispatch
        .dispatch(request(0, "replay"))
        .expect("test operation succeeds");
    let first_task = task_id(&mut first).await;
    drop(first.sender);
    let replayed = task_id(&mut second).await;
    assert_eq!(first_task, replayed);
    second
        .sender
        .send(result(&replayed))
        .expect("test operation succeeds");
    assert!(
        matches!(completed(&mut handle).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "second")
    );
    let mut after_output = dispatch
        .dispatch(request(0, "after-output"))
        .expect("test operation succeeds");
    let assigned = task_id(&mut second).await;
    second
        .sender
        .send(heartbeat(&assigned))
        .expect("test operation succeeds");
    assert!(is_assigned_to(
        &next_event(&mut after_output).await,
        "second"
    ));
    assert!(matches!(
        after_output.next().await,
        Some(DispatchEvent::Output(_))
    ));
    drop(second.sender);
    assert!(matches!(
        completed(&mut after_output).await,
        DispatchOutcome::DispatchError {
            reason: DispatchTaskErrorReason::WorkerDisconnected,
            ..
        }
    ));
}

#[tokio::test]
async fn assignment_events_follow_each_worker_that_receives_the_task_before_output() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut first = register_worker(&server.channel, registration("Flow", "first")).await;
    let mut handle = dispatch
        .dispatch(request(0, "assignments"))
        .expect("dispatch starts");
    let first_task = task_id(&mut first).await;
    assert!(is_assigned_to(&next_event(&mut handle).await, "first"));
    let mut second = register_worker(&server.channel, registration("Flow", "second")).await;
    first.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: first_task,
            reason: PollWorkerTaskRejectReason::NoCapacity as i32,
        },
    ));
    assert!(matches!(
        next_event(&mut handle).await,
        DispatchEvent::Unassigned
    ));
    let second_task = task_id(&mut second).await;
    assert!(is_assigned_to(&next_event(&mut handle).await, "second"));
    second
        .sender
        .send(result(&second_task))
        .expect("result sends");
    assert!(matches!(
        next_event(&mut handle).await,
        DispatchEvent::Completed(DispatchOutcome::WorkerResult { app_worker_id, .. })
            if app_worker_id == "second"
    ));
}

#[tokio::test]
async fn cancellation_waits_for_final_frame_or_drops_stream_after_one_second() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut first = dispatch
        .dispatch(request(0, "cancel-final"))
        .expect("test operation succeeds");
    let first_task = task_id(&mut worker).await;
    first.cancel();
    assert!(
        matches!(worker.next().await.frame, Some(poll_worker_task_response::Frame::CancelTask(cancel)) if cancel.task_id == first_task)
    );
    worker
        .sender
        .send(result(&first_task))
        .expect("test operation succeeds");
    assert!(matches!(
        completed(&mut first).await,
        DispatchOutcome::Cancelled
    ));
    let mut second = dispatch
        .dispatch(request(0, "cancel-no-final"))
        .expect("test operation succeeds");
    let second_task = task_id(&mut worker).await;
    second.cancel();
    assert!(
        matches!(worker.next().await.frame, Some(poll_worker_task_response::Frame::CancelTask(cancel)) if cancel.task_id == second_task)
    );
    assert!(matches!(
        completed(&mut second).await,
        DispatchOutcome::Cancelled
    ));
    assert!(
        tokio::time::timeout(Duration::from_secs(2), worker.stream.message())
            .await
            .expect("test operation succeeds")
            .expect("test operation succeeds")
            .is_none()
    );
}

#[tokio::test]
async fn idle_ping_shutdown_reconnect_and_tenant_queues_are_isolated() {
    let config = MatchingConfig {
        ping_interval: Duration::from_millis(20),
        ..Default::default()
    };
    let dispatch = dispatch_with_config(config);
    let _tenant_zero = start_server(dispatch.clone(), 0).await;
    let tenant_one = start_server(dispatch.clone(), 1).await;
    let mut worker = register_worker(&tenant_one.channel, registration("Flow", "worker")).await;
    assert!(matches!(
        worker.next().await.frame,
        Some(poll_worker_task_response::Frame::Ping(_))
    ));
    let mut missing = request(0, "tenant-zero");
    missing.dispatch_wait = Some(Duration::from_millis(30));
    let mut missing_handle = dispatch.dispatch(missing).expect("test operation succeeds");
    assert!(matches!(
        completed(&mut missing_handle).await,
        DispatchOutcome::DispatchError {
            reason: DispatchTaskErrorReason::NoWorkerAvailable,
            ..
        }
    ));
    let mut tenant_one_handle = dispatch
        .dispatch(request(1, "tenant-one"))
        .expect("test operation succeeds");
    let assigned = loop {
        match worker.next().await.frame {
            Some(poll_worker_task_response::Frame::Task(task)) => break task.task_id,
            // A busy stream may get a keepalive with no frame before its task.
            Some(poll_worker_task_response::Frame::Ping(_)) | None => {}
            other => panic!("unexpected {other:?}"),
        }
    };
    worker
        .sender
        .send(result(&assigned))
        .expect("test operation succeeds");
    assert!(matches!(
        completed(&mut tenant_one_handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    dispatch.shutdown();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match worker.next().await.frame {
                Some(poll_worker_task_response::Frame::Reconnect(_)) => break,
                Some(poll_worker_task_response::Frame::Ping(_)) | None => {}
                other => panic!("expected reconnect, got {other:?}"),
            }
        }
    })
    .await
    .expect("reconnect arrives promptly");
    assert!(
        tokio::time::timeout(Duration::from_secs(3), worker.stream.message())
            .await
            .expect("stream closes promptly")
            .expect("stream status succeeds")
            .is_none()
    );
}

#[tokio::test]
async fn node_and_worker_stream_limits_use_resource_exhausted() {
    let config = MatchingConfig {
        max_streams: 2,
        max_concurrent_tasks_cap: 1,
        ..Default::default()
    };
    let dispatch = dispatch_with_config(config);
    let server = start_server(dispatch, 0).await;
    let _first = register_worker(&server.channel, registration("Flow", "same-worker")).await;
    let (sender, receiver) = mpsc::unbounded_channel();
    sender
        .send(PollWorkerTaskRequest {
            frame: Some(poll_worker_task_request::Frame::Register(registration(
                "Flow",
                "same-worker",
            ))),
        })
        .expect("test operation succeeds");
    let mut client = WorkerTaskServiceClient::new(server.channel.clone());
    let error = client
        .poll_worker_task(Request::new(UnboundedReceiverStream::new(receiver)))
        .await
        .expect_err("Worker stream limit must fail");
    assert_eq!(error.code(), Code::ResourceExhausted);
    let _second = register_worker(&server.channel, registration("Flow", "other-worker")).await;
    {
        let worker_id = "third-worker";
        let (sender, receiver) = mpsc::unbounded_channel();
        sender
            .send(PollWorkerTaskRequest {
                frame: Some(poll_worker_task_request::Frame::Register(registration(
                    "Flow", worker_id,
                ))),
            })
            .expect("test operation succeeds");
        let mut client = WorkerTaskServiceClient::new(server.channel.clone());
        let error = client
            .poll_worker_task(Request::new(UnboundedReceiverStream::new(receiver)))
            .await
            .expect_err("registration must fail");
        assert_eq!(error.code(), Code::ResourceExhausted);
    }
}

#[tokio::test]
async fn affinity_prefers_the_same_worker_when_an_earlier_stream_is_idle() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut first_worker = register_worker(&server.channel, registration("Flow", "first")).await;
    let mut second_worker = register_worker(&server.channel, registration("Flow", "second")).await;
    let mut blocking = dispatch
        .dispatch(request(0, "different-flow"))
        .expect("dispatch starts");
    let blocking_task = task_id(&mut first_worker).await;
    let mut initial = dispatch
        .dispatch(request(0, "affinity-flow"))
        .expect("dispatch starts");
    let initial_task = task_id(&mut second_worker).await;
    second_worker
        .sender
        .send(result(&initial_task))
        .expect("result sends");
    assert!(matches!(
        completed(&mut initial).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    first_worker
        .sender
        .send(result(&blocking_task))
        .expect("result sends");
    assert!(matches!(
        completed(&mut blocking).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    let mut repeat = dispatch
        .dispatch(request(0, "affinity-flow"))
        .expect("dispatch starts");
    let repeat_task = task_id(&mut second_worker).await;
    second_worker
        .sender
        .send(result(&repeat_task))
        .expect("result sends");
    assert!(
        matches!(completed(&mut repeat).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "second")
    );
}

async fn reserve_flow_step(dispatch: &WorkerDispatch, flow_id: &str) -> ReservedStepStream {
    let step_request = StepStreamRequest {
        partition: PartitionId(0),
        tenant_id: 0,
        flow_id: flow_id.to_owned(),
        flow_type: "Flow".to_owned(),
        task_queue: String::new(),
        step_type: "WorkStep".to_owned(),
        sticky_app_worker_id: None,
    };
    let StepStreamReservation::Reserved(step) = dispatch.reserve_step_stream(step_request).await
    else {
        panic!("a Step stream is idle");
    };
    step
}

/// A late reply to an older RPC keeps the preference a newer Step of the same Flow set.
#[tokio::test]
async fn an_older_rpc_reply_keeps_the_newer_step_worker_preference() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker_a = register_worker(&server.channel, registration("Flow", "worker-a")).await;
    let mut worker_b = register_worker(&server.channel, registration("Flow", "worker-b")).await;
    let mut rpc_request = request(0, "rpc-then-step-flow");
    rpc_request.payload = Arc::new(DispatchTaskPayload::Rpc(InvokeWorkerRpcRequest {
        flow_type: "Flow".to_owned(),
        rpc_name: "Lookup".to_owned(),
        ..Default::default()
    }));
    let mut rpc = dispatch.dispatch(rpc_request).expect("RPC dispatch starts");
    let rpc_task_id = task_id(&mut worker_a).await;
    assert!(is_assigned_to(&next_event(&mut rpc).await, "worker-a"));

    let step = reserve_flow_step(&dispatch, "rpc-then-step-flow").await;
    assert_eq!(step.app_worker_id(), "worker-b");
    let step_request = request(0, "rpc-then-step-flow");
    let mut step = step
        .send_task(
            "later-step".to_owned(),
            Arc::unwrap_or_clone(step_request.payload),
            step_request.deadline,
            None,
        )
        .expect("Step dispatch starts");
    let step_task_id = task_id(&mut worker_b).await;
    worker_b
        .sender
        .send(result(&step_task_id))
        .expect("Step result sends");
    assert!(matches!(step.next().await,
        Some(StepTaskEvent::Completed(DispatchOutcome::WorkerResult { app_worker_id, .. }))
            if app_worker_id == "worker-b"));

    worker_a.send(poll_worker_task_request::Frame::TaskFrame(
        PollWorkerTaskFrame {
            task_id: rpc_task_id,
            output: Some(poll_worker_task_frame::Output::Rpc(
                dex::InvokeWorkerRpcResponse::default(),
            )),
        },
    ));
    assert!(matches!(completed(&mut rpc).await,
        DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "worker-a"));

    let follow_up = reserve_flow_step(&dispatch, "rpc-then-step-flow").await;
    assert_eq!(follow_up.app_worker_id(), "worker-b");
}

#[tokio::test]
async fn unknown_rpc_and_worker_error_are_terminal_outcomes() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut rpc_request = request(0, "rpc-flow");
    rpc_request.payload = Arc::new(DispatchTaskPayload::Rpc(InvokeWorkerRpcRequest {
        flow_type: "Flow".to_owned(),
        rpc_name: "get\x7fStatus".to_owned(),
        ..Default::default()
    }));
    rpc_request.dispatch_wait = Some(Duration::from_millis(50));
    let mut rpc = dispatch.dispatch(rpc_request).expect("dispatch starts");
    let rpc_task = task_id(&mut worker).await;
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: rpc_task,
            reason: PollWorkerTaskRejectReason::UnknownRpc as i32,
        },
    ));
    let outcome = completed(&mut rpc).await;
    let DispatchOutcome::DispatchError { reason, detail } = outcome else {
        panic!("expected unknown RPC rejection, got {outcome:?}");
    };
    assert_eq!(reason, DispatchTaskErrorReason::UnknownName);
    assert_eq!(
        detail,
        "no pull Worker registered RPC \"get\\x7fStatus\" for Flow type \"Flow\""
    );
    let mut error_dispatch = dispatch
        .dispatch(request(0, "error-flow"))
        .expect("dispatch starts");
    let error_task = task_id(&mut worker).await;
    worker.send(poll_worker_task_request::Frame::TaskFrame(
        PollWorkerTaskFrame {
            task_id: error_task,
            output: Some(poll_worker_task_frame::Output::WorkerError(
                WorkerErrorResponse {
                    detail: "failed".to_owned(),
                    ..Default::default()
                },
            )),
        },
    ));
    assert!(
        matches!(completed(&mut error_dispatch).await, DispatchOutcome::WorkerError { app_worker_id, .. } if app_worker_id == "worker")
    );
}

#[tokio::test]
async fn empty_step_method_frames_finish_dispatch_before_the_deadline() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    for method in ["WaitFor", "Execute"] {
        let mut dispatch_request = request(0, method);
        if method == "Execute" {
            dispatch_request.payload =
                Arc::new(DispatchTaskPayload::Execute(InvokeExecuteMethodRequest {
                    flow_type: "Flow".to_owned(),
                    step_type: "WorkStep".to_owned(),
                    ..InvokeExecuteMethodRequest::default()
                }));
        }
        let mut handle = dispatch
            .dispatch(dispatch_request)
            .expect("dispatch starts");
        let assigned = task_id(&mut worker).await;
        let output = if method == "WaitFor" {
            poll_worker_task_frame::Output::WaitFor(InvokeWaitForMethodOutput { output: None })
        } else {
            poll_worker_task_frame::Output::Execute(InvokeExecuteMethodOutput { output: None })
        };
        worker.send(poll_worker_task_request::Frame::TaskFrame(
            PollWorkerTaskFrame {
                task_id: assigned,
                output: Some(output),
            },
        ));
        let outcome = tokio::time::timeout(Duration::from_millis(500), completed(&mut handle))
            .await
            .expect("empty method frame finishes before timeout");
        assert!(
            matches!(outcome, DispatchOutcome::WorkerResult { frame, .. } if frame.output.is_some())
        );
    }
}

#[tokio::test]
async fn busy_worker_reconnects_after_finishing_its_task() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut handle = dispatch
        .dispatch(request(0, "shutdown-flow"))
        .expect("dispatch starts");
    let assigned = task_id(&mut worker).await;
    dispatch.shutdown();
    assert!(
        tokio::time::timeout(Duration::from_millis(40), worker.stream.message())
            .await
            .is_err()
    );
    worker.sender.send(result(&assigned)).expect("result sends");
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    assert!(matches!(
        worker.next().await.frame,
        Some(poll_worker_task_response::Frame::Reconnect(_))
    ));
    match dispatch.dispatch(request(0, "new-flow")) {
        Err(status) => assert_eq!(status.code(), Code::Unavailable),
        Ok(_) => panic!("dispatch must stop"),
    }
}

#[tokio::test]
async fn idle_workers_rotate_in_fifo_order() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut first = register_worker(&server.channel, registration("Flow", "first")).await;
    let mut second = register_worker(&server.channel, registration("Flow", "second")).await;
    for (index, expected) in ["first", "second", "first", "second"].iter().enumerate() {
        let mut handle = dispatch
            .dispatch(request(0, &format!("rotation-{index}")))
            .expect("dispatch starts");
        let (serving_worker, task) = tokio::select! {
            frame = first.next() => ("first", frame),
            frame = second.next() => ("second", frame),
        };
        assert_eq!(serving_worker, *expected);
        let assigned = match task.frame.expect("task frame exists") {
            poll_worker_task_response::Frame::Task(task) => task.task_id,
            other => panic!("expected task, got {other:?}"),
        };
        if serving_worker == "first" {
            first.sender.send(result(&assigned)).expect("result sends");
        } else {
            second.sender.send(result(&assigned)).expect("result sends");
        }
        assert!(matches!(
            completed(&mut handle).await,
            DispatchOutcome::WorkerResult { .. }
        ));
    }
}

#[tokio::test]
async fn registration_always_precedes_a_waiting_dispatch_task() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    for index in 0..32 {
        let mut handle = dispatch
            .dispatch(request(0, &format!("waiting-{index}")))
            .expect("dispatch starts");
        tokio::task::yield_now().await;
        let mut worker = register_worker(
            &server.channel,
            registration("Flow", &format!("worker-{index}")),
        )
        .await;
        let assigned = task_id(&mut worker).await;
        worker.sender.send(result(&assigned)).expect("result sends");
        assert!(matches!(
            completed(&mut handle).await,
            DispatchOutcome::WorkerResult { .. }
        ));
        drop(worker);
    }
}

#[tokio::test]
async fn a_rejection_during_cancel_grace_keeps_the_stream_reusable() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut first = dispatch
        .dispatch(request(0, "cancel-reject"))
        .expect("dispatch starts");
    let assigned = task_id(&mut worker).await;
    first.cancel();
    assert!(matches!(
        worker.next().await.frame,
        Some(poll_worker_task_response::Frame::CancelTask(_))
    ));
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: assigned,
            reason: PollWorkerTaskRejectReason::NoCapacity as i32,
        },
    ));
    assert!(matches!(
        completed(&mut first).await,
        DispatchOutcome::Cancelled
    ));
    let mut second = dispatch
        .dispatch(request(0, "after-cancel-reject"))
        .expect("dispatch starts");
    let next_task = task_id(&mut worker).await;
    worker
        .sender
        .send(result(&next_task))
        .expect("result sends");
    assert!(matches!(
        completed(&mut second).await,
        DispatchOutcome::WorkerResult { .. }
    ));
}

#[tokio::test]
async fn worker_frames_apply_backpressure_when_the_engine_stops_reading() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let (sender, receiver) = mpsc::channel(1);
    sender
        .send(PollWorkerTaskRequest {
            frame: Some(poll_worker_task_request::Frame::Register(registration(
                "Flow", "worker",
            ))),
        })
        .await
        .expect("registration sends");
    let mut client = WorkerTaskServiceClient::new(server.channel.clone());
    let mut stream = client
        .poll_worker_task(Request::new(ReceiverStream::new(receiver)))
        .await
        .expect("poll opens")
        .into_inner();
    assert!(matches!(
        stream
            .message()
            .await
            .expect("registration status")
            .expect("registration frame")
            .frame,
        Some(poll_worker_task_response::Frame::Registered(_))
    ));
    let mut handle = dispatch
        .dispatch(request(0, "backpressure"))
        .expect("dispatch starts");
    let task_id = match stream
        .message()
        .await
        .expect("task status")
        .expect("task frame")
        .frame
        .expect("frame exists")
    {
        poll_worker_task_response::Frame::Task(task) => task.task_id,
        other => panic!("expected task, got {other:?}"),
    };
    let large_heartbeat = PollWorkerTaskRequest {
        frame: Some(poll_worker_task_request::Frame::TaskFrame(
            PollWorkerTaskFrame {
                task_id: task_id.clone(),
                output: Some(poll_worker_task_frame::Output::WaitFor(
                    InvokeWaitForMethodOutput {
                        output: Some(dex::invoke_wait_for_method_output::Output::Heartbeat(
                            StepMethodHeartbeat {
                                value: Some(Value {
                                    kind: Some(dex::value::Kind::StringValue(
                                        "x".repeat(64 * 1024),
                                    )),
                                }),
                            },
                        )),
                    },
                )),
            },
        )),
    };
    let flood_sender = sender.clone();
    let mut flood = tokio::spawn(async move {
        for _ in 0..256 {
            flood_sender
                .send(large_heartbeat.clone())
                .await
                .expect("Worker frame sends");
        }
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(300), &mut flood)
            .await
            .is_err(),
        "Worker sends must stall while the dispatch handle is unread"
    );
    let mut outputs = 0;
    while !flood.is_finished() {
        match tokio::time::timeout(Duration::from_secs(3), handle.next())
            .await
            .expect("output arrives")
            .expect("event exists")
        {
            DispatchEvent::Output(_) => outputs += 1,
            DispatchEvent::Assigned { .. } | DispatchEvent::Unassigned => {}
            DispatchEvent::Completed(outcome) => panic!("unexpected terminal outcome {outcome:?}"),
        }
    }
    flood.await.expect("flood task completes");
    assert!(outputs > 0);
    sender.send(result(&task_id)).await.expect("result sends");
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
}

#[tokio::test]
async fn sticky_wait_falls_back_when_the_sticky_worker_is_busy() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut sticky = register_worker(&server.channel, registration("sticky", "sticky")).await;
    let mut fallback = register_worker(&server.channel, registration("Flow", "fallback")).await;
    let mut busy_request = request(0, "busy-sticky");
    busy_request.sticky_app_worker_id = Some("sticky".to_owned());
    let mut busy = dispatch
        .dispatch(busy_request)
        .expect("busy dispatch starts");
    let busy_task = task_id(&mut sticky).await;
    let mut fallback_request = request(0, "fallback-flow");
    fallback_request.sticky_app_worker_id = Some("sticky".to_owned());
    fallback_request.sticky_wait = Some(Duration::from_millis(50));
    let mut handle = dispatch
        .dispatch(fallback_request)
        .expect("fallback dispatch starts");
    let fallback_task = task_id(&mut fallback).await;
    fallback
        .sender
        .send(result(&fallback_task))
        .expect("fallback result sends");
    assert!(
        matches!(completed(&mut handle).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "fallback")
    );
    sticky
        .sender
        .send(result(&busy_task))
        .expect("busy result sends");
    assert!(matches!(
        completed(&mut busy).await,
        DispatchOutcome::WorkerResult { .. }
    ));
}

#[tokio::test]
async fn unknown_name_on_sticky_queue_excludes_that_worker_from_fallback() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut sticky = register_worker(&server.channel, registration("sticky", "sticky")).await;
    let mut same_worker_flow =
        register_worker(&server.channel, registration("Flow", "sticky")).await;
    let mut fallback = register_worker(&server.channel, registration("Flow", "fallback")).await;
    let mut requested = request(0, "unknown-sticky");
    requested.sticky_app_worker_id = Some("sticky".to_owned());
    let mut handle = dispatch.dispatch(requested).expect("dispatch starts");
    let sticky_task = task_id(&mut sticky).await;
    sticky.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: sticky_task,
            reason: PollWorkerTaskRejectReason::UnknownStep as i32,
        },
    ));
    let fallback_task = task_id(&mut fallback).await;
    fallback
        .sender
        .send(result(&fallback_task))
        .expect("result sends");
    assert!(
        matches!(completed(&mut handle).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "fallback")
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(30), same_worker_flow.stream.message())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn rejection_after_output_is_worker_disconnected() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut handle = dispatch
        .dispatch(request(0, "late-reject"))
        .expect("dispatch starts");
    let assigned = task_id(&mut worker).await;
    worker
        .sender
        .send(heartbeat(&assigned))
        .expect("heartbeat sends");
    assert!(is_assigned_to(&next_event(&mut handle).await, "worker"));
    assert!(matches!(
        handle.next().await,
        Some(DispatchEvent::Output(_))
    ));
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: assigned,
            reason: PollWorkerTaskRejectReason::NoCapacity as i32,
        },
    ));
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::DispatchError {
            reason: DispatchTaskErrorReason::WorkerDisconnected,
            ..
        }
    ));
}

#[tokio::test]
async fn method_deadline_sends_cancel_task() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut deadline_request = request(0, "deadline-flow");
    deadline_request.deadline = SystemTime::now() + Duration::from_millis(500);
    let mut handle = dispatch
        .dispatch(deadline_request)
        .expect("dispatch starts");
    let assigned = task_id(&mut worker).await;
    assert!(
        matches!(worker.next().await.frame, Some(poll_worker_task_response::Frame::CancelTask(cancel)) if cancel.task_id == assigned)
    );
    worker
        .sender
        .send(result(&assigned))
        .expect("final frame sends");
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::DeadlineExceeded
    ));
}

#[tokio::test]
async fn a_search_ends_when_matching_shuts_down() {
    let dispatch = dispatch_with_config(MatchingConfig::default());
    let mut waiting = request(0, "search-shutdown");
    waiting.dispatch_wait = Some(Duration::from_secs(5));
    let mut handle = dispatch.dispatch(waiting).expect("dispatch starts");
    tokio::task::yield_now().await;
    dispatch.shutdown();
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::ServerClosing
    ));
}

#[tokio::test]
async fn an_idle_worker_gets_no_task_once_the_node_lease_is_not_valid() {
    let lease_validity_deadline = LeaseValidityDeadline::disarmed();
    lease_validity_deadline.arm_until(Instant::now() + Duration::from_secs(60));
    let dispatch = WorkerDispatch::new_with_lease_validity_deadline(
        MatchingConfig::default(),
        Arc::new(SystemWallClock),
        NodeMetrics::unregistered(),
        Some(lease_validity_deadline.clone()),
    );
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut served = dispatch
        .dispatch(request(0, "served-flow"))
        .expect("dispatch starts");
    let assigned = task_id(&mut worker).await;
    worker
        .sender
        .send(result(&assigned))
        .expect("final frame sends");
    assert!(matches!(
        completed(&mut served).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    lease_validity_deadline.arm_until(Instant::now());
    let mut refused = dispatch
        .dispatch(request(0, "refused-flow"))
        .expect("dispatch starts");
    assert!(matches!(
        completed(&mut refused).await,
        DispatchOutcome::ServerClosing
    ));
    let next_frame =
        tokio::time::timeout(Duration::from_millis(200), worker.stream.message()).await;
    assert!(
        next_frame.is_err(),
        "the idle Worker must get no Task: {next_frame:?}"
    );
}

#[tokio::test]
async fn per_worker_stream_limits_are_tenant_scoped() {
    let config = MatchingConfig {
        max_streams: 2,
        max_concurrent_tasks_cap: 1,
        ..Default::default()
    };
    let dispatch = dispatch_with_config(config);
    let tenant_zero = start_server(dispatch.clone(), 0).await;
    let tenant_one = start_server(dispatch.clone(), 1).await;
    let _zero_worker =
        register_worker(&tenant_zero.channel, registration("Flow", "same-worker")).await;
    let _one_worker =
        register_worker(&tenant_one.channel, registration("Flow", "same-worker")).await;
}

/// A busy stream gets an empty keepalive response every ping interval and an idle one a Ping.
#[tokio::test(start_paused = true)]
async fn busy_streams_get_keepalives_and_idle_streams_get_pings_every_interval() {
    let ping_interval = Duration::from_secs(20);
    let config = MatchingConfig {
        ping_interval,
        ..Default::default()
    };
    let dispatch = dispatch_with_config(config);
    let server = start_in_memory_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let first_ping = next_after(&mut worker, ping_interval).await;
    assert!(matches!(
        first_ping.frame,
        Some(poll_worker_task_response::Frame::Ping(_))
    ));
    let mut last_keepalive = tokio::time::Instant::now();

    let mut step_request = request(0, "busy-keepalive");
    step_request.deadline = SystemTime::now() + Duration::from_secs(600);
    let mut handle = dispatch.dispatch(step_request).expect("dispatch starts");
    let assigned = loop {
        match next_after(&mut worker, ping_interval).await.frame {
            Some(poll_worker_task_response::Frame::Task(task)) => break task.task_id,
            None => last_keepalive = tokio::time::Instant::now(),
            other => panic!("expected the task, got {other:?}"),
        }
    };
    for _ in 0..3 {
        let keepalive = next_after(&mut worker, ping_interval).await;
        assert_eq!(keepalive.frame, None, "a busy stream gets only keepalives");
        let now = tokio::time::Instant::now();
        assert_eq!(now - last_keepalive, ping_interval);
        last_keepalive = now;
    }

    worker.sender.send(result(&assigned)).expect("result sends");
    assert!(matches!(
        completed(&mut handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    let idle_ping = next_after(&mut worker, ping_interval).await;
    assert!(matches!(
        idle_ping.frame,
        Some(poll_worker_task_response::Frame::Ping(_))
    ));
    assert_eq!(tokio::time::Instant::now() - last_keepalive, ping_interval);
}

/// Returns the next response, which must arrive within about `ping_interval` of paused time.
async fn next_after(worker: &mut TestWorker, ping_interval: Duration) -> PollWorkerTaskResponse {
    // The margin keeps the timeout from tying with a keepalive tick.
    tokio::time::timeout(
        ping_interval + Duration::from_secs(1),
        worker.stream.message(),
    )
    .await
    .expect("a response arrives within one ping interval")
    .expect("the stream stays healthy")
    .expect("the stream stays open")
}

/// Serves `dispatch` over an in-memory connection, so paused time never races socket I/O.
async fn start_in_memory_server(dispatch: WorkerDispatch, tenant_id: u64) -> TestServer {
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let task = tokio::spawn(async move {
        Server::builder()
            .add_service(WorkerTaskServiceServer::new(
                dispatch.service_for_tenant(tenant_id),
            ))
            .serve_with_incoming(tokio_stream::once(Ok::<_, std::io::Error>(server_io)))
            .await
            .expect("the in-memory server runs until the test ends");
    });
    let connector = InMemoryConnector {
        stream: Arc::new(std::sync::Mutex::new(Some(client_io))),
    };
    let channel = Endpoint::from_static("http://in-memory.test")
        .connect_with_connector(connector)
        .await
        .expect("the in-memory connection opens");
    TestServer { channel, task }
}

/// Hands the client end of one in-memory connection to the first dial.
#[derive(Clone)]
struct InMemoryConnector {
    stream: Arc<std::sync::Mutex<Option<tokio::io::DuplexStream>>>,
}

impl Service<Uri> for InMemoryConnector {
    type Response = TokioIo<tokio::io::DuplexStream>;
    type Error = std::io::Error;
    type Future = std::future::Ready<Result<Self::Response, Self::Error>>;

    fn poll_ready(
        &mut self,
        _context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn call(&mut self, _uri: Uri) -> Self::Future {
        let stream = self
            .stream
            .lock()
            .expect("the connector lock is never poisoned")
            .take();
        std::future::ready(
            stream
                .map(TokioIo::new)
                .ok_or_else(|| std::io::Error::other("the in-memory connection is already used")),
        )
    }
}

fn request_for_step(flow_id: &str, step_type: &str) -> DispatchRequest {
    let mut step_request = request(0, flow_id);
    step_request.payload = Arc::new(DispatchTaskPayload::WaitFor(InvokeWaitForMethodRequest {
        flow_type: "Flow".to_owned(),
        step_type: step_type.to_owned(),
        ..Default::default()
    }));
    step_request.dispatch_wait = Some(Duration::from_secs(5));
    step_request
}

/// Returns the next task's ID and Step type.
async fn step_task(worker: &mut TestWorker) -> (String, String) {
    match worker.next().await.frame.expect("frame exists") {
        poll_worker_task_response::Frame::Task(task) => match task.request {
            Some(poll_worker_task::Request::WaitFor(wait_for)) => {
                (task.task_id, wait_for.step_type)
            }
            other => panic!("expected a WaitFor task, got {other:?}"),
        },
        other => panic!("expected task, got {other:?}"),
    }
}

/// Polls until `count` dispatches are searching without an assigned Worker.
async fn wait_for_queued_tasks(metrics: &NodeMetrics, count: i64) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while metrics.matching_queued_tasks.get() != count {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("dispatches start waiting");
}

#[tokio::test]
async fn an_idle_stream_skips_a_waiter_that_excludes_it() {
    let metrics = NodeMetrics::unregistered();
    let dispatch = WorkerDispatch::new_with_metrics(
        MatchingConfig::default(),
        Arc::new(SystemWallClock),
        metrics.clone(),
    );
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let _unknown_handle = dispatch
        .dispatch(request_for_step("unknown", "UnknownStep"))
        .expect("dispatch starts");
    let (rejected, _) = step_task(&mut worker).await;
    // Unlike a capacity backoff, this exclusion lasts for the whole search, so no timing matters.
    worker.send(poll_worker_task_request::Frame::Reject(
        PollWorkerTaskReject {
            task_id: rejected,
            reason: PollWorkerTaskRejectReason::UnknownStep as i32,
        },
    ));
    let mut busy_handle = dispatch
        .dispatch(request_for_step("busy", "BusyStep"))
        .expect("dispatch starts");
    let (busy_task, busy_step) = step_task(&mut worker).await;
    assert_eq!(busy_step, "BusyStep");
    let mut eligible_handle = dispatch
        .dispatch(request_for_step("eligible", "EligibleStep"))
        .expect("dispatch starts");
    // On this single-threaded runtime, counted dispatches have already registered as waiters.
    wait_for_queued_tasks(&metrics, 2).await;
    worker
        .sender
        .send(result(&busy_task))
        .expect("result sends");
    assert!(matches!(
        completed(&mut busy_handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    // The older waiter excludes this Worker ID, so the stream must wake the newer one.
    let (eligible_task, eligible_step) = step_task(&mut worker).await;
    assert_eq!(eligible_step, "EligibleStep");
    worker
        .sender
        .send(result(&eligible_task))
        .expect("result sends");
    assert!(matches!(
        completed(&mut eligible_handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
}

#[tokio::test]
async fn one_stream_serves_many_waiting_dispatches_in_arrival_order() {
    let metrics = NodeMetrics::unregistered();
    let dispatch = WorkerDispatch::new_with_metrics(
        MatchingConfig::default(),
        Arc::new(SystemWallClock),
        metrics.clone(),
    );
    let server = start_server(dispatch.clone(), 0).await;
    let mut worker = register_worker(&server.channel, registration("Flow", "worker")).await;
    let mut busy_handle = dispatch
        .dispatch(request_for_step("busy", "BusyStep"))
        .expect("dispatch starts");
    let (busy_task, _) = step_task(&mut worker).await;
    let waiting_count = 64;
    let mut handles = Vec::new();
    for index in 0..waiting_count {
        handles.push(
            dispatch
                .dispatch(request_for_step(
                    &format!("waiting-{index}"),
                    &format!("Step{index}"),
                ))
                .expect("dispatch starts"),
        );
    }
    wait_for_queued_tasks(&metrics, waiting_count).await;
    worker
        .sender
        .send(result(&busy_task))
        .expect("result sends");
    assert!(matches!(
        completed(&mut busy_handle).await,
        DispatchOutcome::WorkerResult { .. }
    ));
    for (index, handle) in handles.iter_mut().enumerate() {
        let (assigned, step_type) = step_task(&mut worker).await;
        assert_eq!(step_type, format!("Step{index}"));
        worker.sender.send(result(&assigned)).expect("result sends");
        assert!(matches!(
            completed(handle).await,
            DispatchOutcome::WorkerResult { .. }
        ));
    }
    assert_eq!(metrics.matching_queued_tasks.get(), 0);
}

#[tokio::test]
async fn a_sticky_search_falls_back_when_its_last_stream_disconnects() {
    let metrics = NodeMetrics::unregistered();
    let dispatch = WorkerDispatch::new_with_metrics(
        MatchingConfig::default(),
        Arc::new(SystemWallClock),
        metrics.clone(),
    );
    let server = start_server(dispatch.clone(), 0).await;
    let mut sticky = register_worker(&server.channel, registration("sticky", "sticky")).await;
    let mut fallback = register_worker(&server.channel, registration("Flow", "fallback")).await;
    // The busy task's Flow type has no Worker, so it never competes for the fallback Worker.
    let mut busy_request = request(0, "busy-sticky");
    busy_request.flow_type = "Unserved".to_owned();
    busy_request.sticky_app_worker_id = Some("sticky".to_owned());
    let _busy = dispatch
        .dispatch(busy_request)
        .expect("busy dispatch starts");
    task_id(&mut sticky).await;
    let mut waiting_request = request_for_step("waiting-sticky", "WaitingStep");
    waiting_request.sticky_app_worker_id = Some("sticky".to_owned());
    let mut waiting = dispatch
        .dispatch(waiting_request)
        .expect("waiting dispatch starts");
    wait_for_queued_tasks(&metrics, 1).await;
    let disconnected_at = Instant::now();
    drop(sticky);
    // The default five-second sticky wait must not delay the fallback.
    let (fallback_task, step_type) = step_task(&mut fallback).await;
    assert_eq!(step_type, "WaitingStep");
    assert!(disconnected_at.elapsed() < Duration::from_secs(2));
    fallback
        .sender
        .send(result(&fallback_task))
        .expect("fallback result sends");
    assert!(
        matches!(completed(&mut waiting).await, DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "fallback")
    );
}
