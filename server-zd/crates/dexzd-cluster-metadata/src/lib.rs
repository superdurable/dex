// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Cluster object, partition manifest, and node leases that decide which server-zd node owns each partition.

mod cluster;
mod embedding_application;
mod error;
mod lease;
mod lease_acquisition;
mod lease_validity_deadline;
mod manifest;
mod registry;

pub use cluster::{ClusterBootstrap, ClusterConfig, bootstrap_or_validate, read_cluster};
pub use embedding_application::EmbeddingApplication;
pub use error::MetadataError;
pub use lease::{
    LeaseHandle, LeaseObservers, LeaseReleaseError, LeaseStatus, acquire_lease,
    acquire_lease_with_holder_process_id,
};
pub use lease_acquisition::{
    LeaseAcquisitionDelay, LeaseConfig, LeaseObjectStores, read_node_lease,
};
pub use lease_validity_deadline::{LeaseAuthorization, LeaseValidity, LeaseValidityDeadline};
pub use manifest::{
    ManifestChange, NodeConfig, bump_node_epoch, create_initial_manifest, raise_version_barrier,
    read_manifest, record_application_version_seal, recorded_application_version, update_manifest,
    update_partition_snapshot, validate_application_version_seal_snapshot,
};
pub use registry::{
    AttributeIndexCapacity, AttributeIndexDeclaration, read_attribute_index_registry,
    register_attribute_indexes, validate_attribute_index_capacity,
};

/// First behavior version supported by this binary.
pub const MIN_BEHAVIOR_VERSION: u32 = 1;
/// Latest behavior version this binary can write.
pub const MAX_BEHAVIOR_VERSION: u32 = 1;
/// Persistent metadata format written when a cluster is created.
pub const METADATA_FORMAT_VERSION: u32 = 1;
/// Manifest format of a version barrier that records an application version seal snapshot.
///
/// A seal raises the barrier's format version to it. A binary built before the seal checks
/// this barrier and refuses every manifest write, so it cannot drop the seal snapshot.
pub const APPLICATION_VERSION_SEAL_FORMAT_VERSION: u32 = 2;
/// Highest version barrier format that this binary's conditional manifest writes support.
///
/// Every manifest write fails with `UnsupportedVersionBarrier` above it. A higher format by
/// itself does not stop a hot standby of an older binary from reading the manifest and
/// following the log.
pub const MAX_METADATA_FORMAT_VERSION: u32 = APPLICATION_VERSION_SEAL_FORMAT_VERSION;
