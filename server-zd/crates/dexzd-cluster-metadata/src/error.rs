// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use dexzd_keyspace::{NodeIdentifierError, PartitionHashError};
use dexzd_object_store::ObjectStoreError;
use dexzd_protocol::dex::IndexType;

/// Failure to read or change cluster metadata.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum MetadataError {
    /// Object storage could not complete an operation.
    #[error(transparent)]
    Store(#[from] ObjectStoreError),
    /// Startup could not confirm release of an acquired lease.
    #[error("node lease release after unfinished acquisition failed: {detail}")]
    LeaseRelease {
        /// The release failure and preceding startup error, if any.
        detail: String,
    },
    /// A stored protobuf could not be decoded.
    #[error("invalid {key} metadata: {source}")]
    Decode {
        /// Object key.
        key: &'static str,
        /// Protobuf decode failure.
        #[source]
        source: prost::DecodeError,
    },
    /// Cluster configuration differs from the stored cluster object.
    #[error("cluster {field} mismatch: configured {configured}, stored {stored}")]
    ClusterMismatch {
        /// Mismatched field.
        field: &'static str,
        /// Configured or binary value.
        configured: String,
        /// Stored value.
        stored: String,
    },
    /// The configured partition count differs from the count the cluster object recorded at creation.
    #[error(
        "cluster partition count mismatch: configured {configured}, but the cluster object \
         records {stored}; the partition count is fixed when a cluster is created, so configure \
         {stored} partitions to open this cluster"
    )]
    PartitionCountMismatch {
        /// Configured partition count.
        configured: u32,
        /// Partition count stored in the cluster object.
        stored: u32,
    },
    /// Partition hash parameters are invalid.
    #[error(transparent)]
    PartitionHash(#[from] PartitionHashError),
    /// A configured node ID cannot appear in object keys.
    #[error(transparent)]
    InvalidNodeIdentifier(#[from] NodeIdentifierError),
    /// A metadata setting is invalid.
    #[error("invalid {field} configuration: {detail}")]
    InvalidConfig {
        /// Configured field.
        field: &'static str,
        /// Rejection reason.
        detail: String,
    },
    /// The operating system could not supply random bytes.
    #[error("OS random generator failed: {detail}")]
    RandomSource {
        /// Random source error.
        detail: String,
    },
    /// A metadata value violates the persistent format.
    #[error("invalid {key} metadata: {detail}")]
    InvalidMetadata {
        /// Object key.
        key: &'static str,
        /// Invalid content or configuration.
        detail: String,
    },
    /// This binary cannot safely update a manifest with a newer version barrier.
    #[error("unsupported version barrier: behavior {behavior_version}, format {format_version}")]
    UnsupportedVersionBarrier {
        /// Barrier behavior version.
        behavior_version: u32,
        /// Barrier format version.
        format_version: u32,
    },
    /// The manifest records an embedding application version that this binary cannot apply.
    #[error(
        "the cluster records version {recorded} of embedding application {application_name:?}, \
         but this binary supports versions {oldest_supported} to {newest_supported}; start a \
         binary that supports version {recorded}"
    )]
    UnsupportedApplicationVersion {
        /// Name of the embedding application.
        application_name: String,
        /// Application version in the manifest's version barrier.
        recorded: u32,
        /// Oldest application version this binary applies.
        oldest_supported: u32,
        /// Newest application version this binary applies.
        newest_supported: u32,
    },
    /// The manifest records an embedding application version that this binary applies but
    /// does not write, so the binary may follow the cluster but not own it.
    #[error(
        "the cluster records version {recorded} of embedding application {application_name:?}, \
         but this binary writes version {current_version}; only a binary that writes version \
         {recorded} may take the lease, and a seal changes the recorded version"
    )]
    ApplicationVersionNotCurrent {
        /// Name of the embedding application.
        application_name: String,
        /// Application version in the manifest's version barrier.
        recorded: u32,
        /// Application version this binary writes.
        current_version: u32,
    },
    /// The manifest records another embedding application version than the caller expected.
    #[error(
        "the cluster records application version {recorded}, not the expected version \
         {expected}; read the manifest's version barrier and retry with its version"
    )]
    UnexpectedApplicationVersion {
        /// Application version the caller expected the barrier to record.
        expected: u32,
        /// Application version the manifest's version barrier records.
        recorded: u32,
    },
    /// A required object is absent.
    #[error("{key} metadata is missing")]
    Missing {
        /// Object key.
        key: &'static str,
    },
    /// An index key was already registered with another type.
    #[error(
        "tenant {tenant_id} attribute index {index_key:?} has type {existing_type}, requested {requested_type}"
    )]
    AttributeIndexConflict {
        /// Tenant ID.
        tenant_id: u64,
        /// Index key.
        index_key: String,
        /// Existing index type.
        existing_type: i32,
        /// Requested index type.
        requested_type: i32,
    },
    /// A tenant has no remaining slots for this Attribute index type.
    #[error(
        "tenant {tenant_id} Attribute index type {index_type:?} exceeds limit {limit}; registered keys: {registered_keys:?}; rejected new keys: {rejected_keys:?}"
    )]
    AttributeIndexCapacityExceeded {
        /// Tenant whose capacity is exhausted.
        tenant_id: u64,
        /// Public Dex index type.
        index_type: IndexType,
        /// Maximum distinct keys for the type.
        limit: usize,
        /// Keys occupying this tenant's slots for the type.
        registered_keys: Vec<String>,
        /// New keys rejected for this tenant and type; empty during startup validation.
        rejected_keys: Vec<String>,
    },
    /// Another process holds the requested node lease.
    #[error("node {node_id:?} lease is held by another process until {expires_at_unix_micros}")]
    LeaseHeld {
        /// Node ID.
        node_id: String,
        /// Lease expiry.
        expires_at_unix_micros: i64,
    },
    /// This process no longer holds its node lease.
    #[error("node {node_id:?} lease was lost: {detail}")]
    LeaseLost {
        /// Node ID.
        node_id: String,
        /// Why the lease was lost.
        detail: String,
    },
    /// A version or epoch cannot be increased.
    #[error("{field} overflow")]
    Overflow {
        /// Counter name.
        field: &'static str,
    },
}
