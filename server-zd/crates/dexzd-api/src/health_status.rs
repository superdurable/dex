// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use dexzd_cluster_metadata::LeaseValidityDeadline;
use tokio::sync::watch;
use tokio_stream::Stream;
use tokio_stream::wrappers::WatchStream;
use tonic::{Request, Response, Status};
use tonic_health::ServingStatus;
use tonic_health::pb::health_server::{Health, HealthServer};
use tonic_health::pb::{HealthCheckRequest, HealthCheckResponse, health_check_response};
use tonic_health::server::{HealthReporter, HealthService};

/// Service names that `grpc.health.v1` reports; `dexcli dev` waits until all are SERVING.
pub const HEALTH_SERVICE_NAMES: [&str; 3] = ["", "dex.FlowService", "dex.WorkerTaskService"];
/// Health name SERVING only on a hot standby within its lag threshold; for rollouts, never readiness.
pub const HOT_STANDBY_HEALTH_SERVICE_NAME: &str = "dex.HotStandby";

/// Controls the `grpc.health.v1` status of every Dex readiness name together, and of the hot standby name.
#[derive(Clone)]
pub struct HealthStatus {
    reporter: HealthReporter,
    lease_validity_deadline: LeaseValidityDeadline,
}

impl HealthStatus {
    /// Creates the health service with every name NOT_SERVING; readiness also follows `lease_validity_deadline`.
    pub async fn new(
        lease_validity_deadline: LeaseValidityDeadline,
    ) -> (Self, HealthServer<impl Health>) {
        let (reporter, _server) = tonic_health::server::health_reporter();
        let status = Self {
            reporter,
            lease_validity_deadline,
        };
        status.set(ServingStatus::NotServing).await;
        status.set_hot_standby(false).await;
        let server = status.server(InstancePublicCalls::new(true));
        (status, server)
    }

    /// Returns another health service over the same statuses, for a new gRPC server instance.
    ///
    /// Readiness names answer NOT_SERVING unless `public_calls` reports that the instance serves
    /// public calls, so readiness implies served calls.
    pub fn server(&self, public_calls: InstancePublicCalls) -> HealthServer<impl Health + use<>> {
        HealthServer::new(LeaseCheckedHealth {
            reported: HealthService::from_health_reporter(self.reporter.clone()),
            lease_validity_deadline: self.lease_validity_deadline.clone(),
            public_calls,
        })
    }

    /// Reports whether this process is a hot standby within its lag threshold.
    pub async fn set_hot_standby(&self, is_hot_standby: bool) {
        let status = if is_hot_standby {
            ServingStatus::Serving
        } else {
            ServingStatus::NotServing
        };
        self.reporter
            .set_service_status(HOT_STANDBY_HEALTH_SERVICE_NAME, status)
            .await;
    }

    /// Reports SERVING for every readiness name.
    pub async fn set_serving(&self) {
        self.set(ServingStatus::Serving).await;
    }

    /// Reports NOT_SERVING for every readiness name, for example during shutdown.
    pub async fn set_not_serving(&self) {
        self.set(ServingStatus::NotServing).await;
    }

    async fn set(&self, status: ServingStatus) {
        for service_name in HEALTH_SERVICE_NAMES {
            self.reporter.set_service_status(service_name, status).await;
        }
    }
}

/// Whether one gRPC server instance serves public calls; the shared reporter cannot tell instances apart.
#[derive(Clone, Debug)]
pub struct InstancePublicCalls {
    is_serving: Arc<watch::Sender<bool>>,
}

impl InstancePublicCalls {
    /// Creates the switch of a new instance, which serves public calls when `is_serving`.
    pub fn new(is_serving: bool) -> Self {
        let (is_serving, _) = watch::channel(is_serving);
        Self {
            is_serving: Arc::new(is_serving),
        }
    }

    /// Makes the instance's readiness names answer NOT_SERVING from now on; it never serves again.
    pub fn stop_serving(&self) {
        self.is_serving.send_replace(false);
    }

    /// Returns whether the instance still serves public calls.
    pub fn is_serving(&self) -> bool {
        *self.is_serving.borrow()
    }

    fn changes(&self) -> WatchStream<bool> {
        WatchStream::new(self.is_serving.subscribe())
    }
}

/// Readiness names answer NOT_SERVING while the lease is invalid; Watch streams miss a passing deadline.
struct LeaseCheckedHealth {
    reported: HealthService,
    lease_validity_deadline: LeaseValidityDeadline,
    public_calls: InstancePublicCalls,
}

#[tonic::async_trait]
impl Health for LeaseCheckedHealth {
    async fn check(
        &self,
        request: Request<HealthCheckRequest>,
    ) -> Result<Response<HealthCheckResponse>, Status> {
        let is_readiness_name = HEALTH_SERVICE_NAMES.contains(&request.get_ref().service.as_str());
        let mut response = self.reported.check(request).await?;
        if is_readiness_name
            && (!self.public_calls.is_serving()
                || !self.lease_validity_deadline.is_valid_at(Instant::now()))
        {
            response.get_mut().status = health_check_response::ServingStatus::NotServing as i32;
        }
        Ok(response)
    }

    type WatchStream = InstanceHealthWatchStream;

    async fn watch(
        &self,
        request: Request<HealthCheckRequest>,
    ) -> Result<Response<Self::WatchStream>, Status> {
        let is_readiness_name = HEALTH_SERVICE_NAMES.contains(&request.get_ref().service.as_str());
        let reported = self.reported.watch(request).await?.into_inner();
        let instance_changes = is_readiness_name.then(|| self.public_calls.changes());
        Ok(Response::new(InstanceHealthWatchStream {
            reported,
            public_calls: self.public_calls.clone(),
            instance_changes,
            last_sent_status: None,
        }))
    }
}

/// A Watch whose readiness names answer NOT_SERVING once the instance stops; other names pass through.
struct InstanceHealthWatchStream {
    reported: <HealthService as Health>::WatchStream,
    public_calls: InstancePublicCalls,
    /// Wakes the stream when the instance stops serving; `None` for names other than readiness names.
    instance_changes: Option<WatchStream<bool>>,
    last_sent_status: Option<i32>,
}

impl InstanceHealthWatchStream {
    /// Drains instance switch changes; returns NOT_SERVING once the instance stopped and it was not sent.
    fn poll_instance_stop(&mut self, context: &mut Context<'_>) -> Option<HealthCheckResponse> {
        let changes = self.instance_changes.as_mut()?;
        while let Poll::Ready(Some(_)) = Pin::new(&mut *changes).poll_next(context) {}
        let not_serving = health_check_response::ServingStatus::NotServing as i32;
        if self.public_calls.is_serving() || self.last_sent_status == Some(not_serving) {
            return None;
        }
        self.last_sent_status = Some(not_serving);
        Some(HealthCheckResponse {
            status: not_serving,
        })
    }
}

impl Stream for InstanceHealthWatchStream {
    type Item = Result<HealthCheckResponse, Status>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = &mut *self;
        if let Some(stopped) = this.poll_instance_stop(context) {
            return Poll::Ready(Some(Ok(stopped)));
        }
        loop {
            let mut response = match Pin::new(&mut this.reported).poll_next(context) {
                Poll::Ready(Some(Ok(response))) => response,
                other => return other,
            };
            if this.instance_changes.is_some() && !this.public_calls.is_serving() {
                response.status = health_check_response::ServingStatus::NotServing as i32;
            }
            if this.last_sent_status == Some(response.status) {
                continue;
            }
            this.last_sent_status = Some(response.status);
            return Poll::Ready(Some(Ok(response)));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn readiness_answers_not_serving_once_the_instance_stops_serving_public_calls() {
        let lease_validity_deadline = LeaseValidityDeadline::disarmed();
        lease_validity_deadline.arm_until(Instant::now() + Duration::from_secs(60));
        let (status, _server) = HealthStatus::new(lease_validity_deadline.clone()).await;
        let public_calls = InstancePublicCalls::new(true);
        let health = LeaseCheckedHealth {
            reported: HealthService::from_health_reporter(status.reporter.clone()),
            lease_validity_deadline,
            public_calls: public_calls.clone(),
        };
        status.set_serving().await;
        for service_name in HEALTH_SERVICE_NAMES {
            assert_eq!(
                readiness(&health, service_name).await,
                health_check_response::ServingStatus::Serving as i32
            );
        }
        public_calls.stop_serving();
        // The shared reporter may report SERVING again, as after a take-back by this process.
        status.set_serving().await;
        for service_name in HEALTH_SERVICE_NAMES {
            assert_eq!(
                readiness(&health, service_name).await,
                health_check_response::ServingStatus::NotServing as i32
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn readiness_watch_never_reports_serving_after_the_instance_stops_serving() {
        let (status, _server) = HealthStatus::new(LeaseValidityDeadline::disarmed()).await;
        let public_calls = InstancePublicCalls::new(true);
        let health = lease_checked_health(&status, &public_calls);
        status.set_serving().await;
        let mut readiness_watches = Vec::new();
        for service_name in HEALTH_SERVICE_NAMES {
            let mut stream = watch(&health, service_name).await;
            assert_eq!(next_status(&mut stream).await, Some(SERVING));
            readiness_watches.push(stream);
        }
        let mut hot_standby_watch = watch(&health, HOT_STANDBY_HEALTH_SERVICE_NAME).await;
        assert_eq!(next_status(&mut hot_standby_watch).await, Some(NOT_SERVING));

        public_calls.stop_serving();
        for stream in &mut readiness_watches {
            assert_eq!(next_status(stream).await, Some(NOT_SERVING));
        }
        // A take-back sets the shared reporter SERVING again; this instance stays NOT_SERVING.
        status.set_not_serving().await;
        status.set_serving().await;
        status.set_hot_standby(true).await;
        for stream in &mut readiness_watches {
            assert_eq!(next_status(stream).await, None);
        }
        assert_eq!(next_status(&mut hot_standby_watch).await, Some(SERVING));
    }

    #[tokio::test(start_paused = true)]
    async fn readiness_watch_on_an_instance_that_never_served_reports_not_serving() {
        let (status, _server) = HealthStatus::new(LeaseValidityDeadline::disarmed()).await;
        let health = lease_checked_health(&status, &InstancePublicCalls::new(false));
        status.set_serving().await;
        let mut stream = watch(&health, "").await;
        assert_eq!(next_status(&mut stream).await, Some(NOT_SERVING));
        status.set_not_serving().await;
        status.set_serving().await;
        assert_eq!(next_status(&mut stream).await, None);
    }

    const SERVING: i32 = health_check_response::ServingStatus::Serving as i32;
    const NOT_SERVING: i32 = health_check_response::ServingStatus::NotServing as i32;
    /// Paused time advances at once, so a quiet stream answers `None` without a real wait.
    const QUIET_STREAM_WAIT: Duration = Duration::from_secs(1);

    fn lease_checked_health(
        status: &HealthStatus,
        public_calls: &InstancePublicCalls,
    ) -> LeaseCheckedHealth {
        LeaseCheckedHealth {
            reported: HealthService::from_health_reporter(status.reporter.clone()),
            lease_validity_deadline: status.lease_validity_deadline.clone(),
            public_calls: public_calls.clone(),
        }
    }

    async fn watch(health: &LeaseCheckedHealth, service_name: &str) -> InstanceHealthWatchStream {
        health
            .watch(Request::new(HealthCheckRequest {
                service: service_name.to_owned(),
            }))
            .await
            .expect("every Dex health name is registered")
            .into_inner()
    }

    /// Returns the next status the stream sends, or `None` when it sends nothing for a while.
    async fn next_status(stream: &mut InstanceHealthWatchStream) -> Option<i32> {
        let next = tokio::time::timeout(QUIET_STREAM_WAIT, tokio_stream::StreamExt::next(stream));
        match next.await {
            Ok(Some(response)) => Some(response.expect("the health stream answers").status),
            Ok(None) => panic!("the health stream ended"),
            Err(_) => None,
        }
    }

    async fn readiness(health: &LeaseCheckedHealth, service_name: &str) -> i32 {
        health
            .check(Request::new(HealthCheckRequest {
                service: service_name.to_owned(),
            }))
            .await
            .expect("every readiness name is registered")
            .into_inner()
            .status
    }
}
