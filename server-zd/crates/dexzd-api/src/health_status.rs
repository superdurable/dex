// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use dexzd_cluster_metadata::LeaseValidityDeadline;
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

/// Whether one gRPC server instance serves public calls; its health service's readiness follows it.
///
/// The process shares one health reporter across instances, so a newer serving instance can report
/// SERVING while an older one refuses public calls. Each instance keeps its own switch.
#[derive(Clone, Debug)]
pub struct InstancePublicCalls {
    is_serving: Arc<AtomicBool>,
}

impl InstancePublicCalls {
    /// Creates the switch of a new instance, which serves public calls when `is_serving`.
    pub fn new(is_serving: bool) -> Self {
        Self {
            is_serving: Arc::new(AtomicBool::new(is_serving)),
        }
    }

    /// Makes the instance's readiness names answer NOT_SERVING from now on; it never serves again.
    pub fn stop_serving(&self) {
        self.is_serving.store(false, Ordering::Release);
    }

    /// Returns whether the instance still serves public calls.
    pub fn is_serving(&self) -> bool {
        self.is_serving.load(Ordering::Acquire)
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

    type WatchStream = <HealthService as Health>::WatchStream;

    async fn watch(
        &self,
        request: Request<HealthCheckRequest>,
    ) -> Result<Response<Self::WatchStream>, Status> {
        self.reported.watch(request).await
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
