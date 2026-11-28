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
pub use lease_validity_deadline::LeaseValidityDeadline;
pub use manifest::{
    ManifestChange, NodeConfig, bump_node_epoch, create_initial_manifest, raise_version_barrier,
    read_manifest, replace_recorded_application_version, update_manifest,
    update_partition_snapshot,
};
pub use registry::{
    AttributeIndexCapacity, AttributeIndexDeclaration, read_attribute_index_registry,
    register_attribute_indexes, validate_attribute_index_capacity,
};

/// First behavior version supported by this binary.
pub const MIN_BEHAVIOR_VERSION: u32 = 1;
/// Latest behavior version this binary can write.
pub const MAX_BEHAVIOR_VERSION: u32 = 1;
/// Persistent metadata format written by this binary.
pub const METADATA_FORMAT_VERSION: u32 = 1;
