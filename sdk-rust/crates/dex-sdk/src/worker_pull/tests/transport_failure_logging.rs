// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use super::*;
use std::fmt::{Debug, Write as _};
use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Metadata, Subscriber};

#[tokio::test]
async fn worker_stream_logs_redact_authentication_details() {
    const SENTINEL: &str = "sentinel-server-detail";
    let logs = Arc::new(Mutex::new(String::new()));
    let _subscriber = tracing::subscriber::set_default(WorkerLogCapture(Arc::clone(&logs)));
    for (code, hint) in [
        (
            Code::Unauthenticated,
            Some("UNAUTHENTICATED: Check the credentials configured for Dex."),
        ),
        (
            Code::PermissionDenied,
            Some(
                "PERMISSION_DENIED: Check that the credentials have permission for this Dex operation.",
            ),
        ),
        (Code::InvalidArgument, None),
    ] {
        logs.lock().expect("captured logs").clear();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind server");
        let address = listener.local_addr().expect("server address");
        let (opened, mut connections) = mpsc::channel(8);
        let server = tokio::spawn(
            Server::builder()
                .add_service(WorkerTaskServiceServer::new(RegistrationService { opened }))
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        let channel = outbound_task_channel(
            Endpoint::from_shared(format!("http://{address}")).expect("endpoint"),
            None,
        );
        let (cache, _directory) = test_cache();
        let dispatcher = WorkerDispatcher::new(
            Registry::new(),
            ValueHydrator::new(FlowServiceClient::new(channel.clone()), cache),
            crate::server_protocol::NegotiatedServerProtocolVersion::default(),
        );
        let worker = PullWorker::new(
            &PullWorkerOptions::new().max_concurrent_tasks(1),
            &dispatcher,
            channel,
            GrpcMessageLimits::default(),
        )
        .expect("pull Worker");
        let registration = Arc::clone(&worker.registration);
        let (stop, shutdown) = watch::channel(false);
        let running = tokio::spawn(async move { worker.run(shutdown).await });
        let sender = timeout(Duration::from_secs(5), connections.recv())
            .await
            .expect("poll connection deadline")
            .expect("poll connection");
        sender
            .send(Err(Status::new(code, SENTINEL)))
            .await
            .expect("send rejection");
        let failure = timeout(Duration::from_secs(5), registration.wait())
            .await
            .expect("poll rejection deadline")
            .expect_err("poll rejected");
        let rejection = failure.pull_registration_error().expect("stream rejection");
        assert_eq!(rejection.status.code(), code);
        assert_eq!(rejection.status.message(), SENTINEL);
        stop.send_replace(true);
        timeout(Duration::from_secs(5), running)
            .await
            .expect("Worker stop deadline")
            .expect("join Worker")
            .expect("stop Worker");
        server.abort();
        assert!(server.await.expect_err("server aborted").is_cancelled());
        let output = logs.lock().expect("captured logs");
        assert!(output.contains("Worker task stream"), "{output}");
        if let Some(hint) = hint {
            assert!(output.contains(hint), "{output}");
            assert!(!output.contains(SENTINEL), "{output}");
        } else {
            assert!(output.contains(SENTINEL), "{output}");
        }
    }
}

struct WorkerLogCapture(Arc<Mutex<String>>);

impl Subscriber for WorkerLogCapture {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.target().starts_with("dex_sdk::worker_pull")
    }

    fn event(&self, event: &Event<'_>) {
        struct LogFields<'a>(&'a mut String);

        impl Visit for LogFields<'_> {
            fn record_debug(&mut self, field: &Field, value: &dyn Debug) {
                writeln!(self.0, "{field}={value:?}").expect("format trace field");
            }
        }

        event.record(&mut LogFields(&mut self.0.lock().expect("captured logs")));
    }

    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }
    fn record(&self, _: &Id, _: &Record<'_>) {}
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}
}
