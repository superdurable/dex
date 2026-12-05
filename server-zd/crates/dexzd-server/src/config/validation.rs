// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use dexzd_keyspace::validate_node_identifier;

use super::engine_config::MAX_APPLIER_LANES;
use super::storage_config::{
    MAX_BACKGROUND_JOBS, MAX_TENCENT_COS_COMMIT_MAX_IN_FLIGHT, MAX_TENCENT_COS_WRITE_BUFFER_BYTES,
    MIN_WRITE_BUFFER_BYTES,
};
use super::{
    Config, ConfigError, CredentialSource, ObjectStoreProvider, ObjectStoreVersionDiscovery,
    SearchBackend,
};

/// Largest encoded log record that the commit log accepts.
const MAX_LOG_RECORD_BYTES: u64 = 32 * 1024 * 1024;
/// Bounds the memory a reader needs to decompress one segment's records block.
const MAX_HISTORY_SEGMENT_TARGET_BYTES: u64 = 256 * 1024 * 1024;
/// Bounds the memory that in-flight history segment uploads hold.
const MAX_HISTORY_UPLOAD_CONCURRENCY: u32 = 1024;
const MIN_HISTORY_UPLOAD_IN_FLIGHT_BYTES: u64 = 1024 * 1024;
const MAX_HISTORY_UPLOAD_IN_FLIGHT_BYTES: u64 = 64 * 1024 * 1024 * 1024;
const MAX_HISTORY_OBJECT_READ_CONCURRENCY: u32 = 1024;

impl Config {
    /// Checks cross-section limits and reports the first failing camelCase YAML field path.
    pub fn validate(&self) -> Result<(), ConfigError> {
        if !self.metrics.listen.is_empty() {
            self.metrics
                .listen
                .parse::<std::net::SocketAddr>()
                .map_err(|_| ConfigError::Invalid {
                    field: "metrics.listen",
                    message: "must be empty or a socket bind address such as 127.0.0.1:9090"
                        .to_owned(),
                })?;
        }
        self.validate_cluster_and_storage()?;
        self.validate_commit_and_recovery()?;
        self.validate_values_and_api()?;
        self.validate_matching_and_streams()?;
        self.validate_search_and_limits()?;
        self.auth.validate()?;
        self.attribute_store.validate()?;
        self.standby.validate(&self.lease)?;
        Ok(())
    }

    fn validate_cluster_and_storage(&self) -> Result<(), ConfigError> {
        validate_node_identifier(&self.cluster.node_id).map_err(|error| ConfigError::Invalid {
            field: "cluster.nodeId",
            message: error.to_string(),
        })?;
        ensure(
            self.cluster.partition_count.is_power_of_two()
                && self.cluster.partition_count <= 65_536,
            "cluster.partitionCount",
            "must be a power of two between 1 and 65536",
        )?;
        ensure(
            !self.object_store.bucket.trim().is_empty(),
            "objectStore.bucket",
            "must be non-empty",
        )?;
        validate_prefix("objectStore.prefix", &self.object_store.prefix)?;
        match self.object_store.provider {
            ObjectStoreProvider::S3
            | ObjectStoreProvider::AliyunOss
            | ObjectStoreProvider::TencentCos => {
                ensure(
                    !self.object_store.region.trim().is_empty(),
                    "objectStore.region",
                    "must be non-empty",
                )?;
                validate_endpoint("objectStore.endpoint", &self.object_store.endpoint)?;
                if self.object_store.credentials_source == CredentialSource::Environment {
                    ensure(
                        self.object_store.credentials.is_some(),
                        "objectStore.credentialsSource",
                        "environment credentials must be resolved before serving",
                    )?;
                }
                validate_create_only_provider_addressing(
                    self.object_store.provider,
                    ("objectStore.endpoint", &self.object_store.endpoint),
                    (
                        "objectStore.forcePathStyle",
                        self.object_store.force_path_style,
                    ),
                )?;
            }
            ObjectStoreProvider::Db9 => {
                ensure(
                    !self.object_store.db9_connection_string.0.trim().is_empty(),
                    "objectStore.provider",
                    "db9 requires DEX_ZD_DB9_CONNECTION_STRING",
                )?;
                ensure(
                    (1..=64).contains(&self.object_store.db9_pool_size),
                    "objectStore.db9PoolSize",
                    "must be 1-64",
                )?;
                ensure(
                    !self.object_store.db9_request_timeout.is_zero(),
                    "objectStore.db9RequestTimeout",
                    "must be positive",
                )?;
                ensure(
                    self.object_store.endpoint.is_empty(),
                    "objectStore.endpoint",
                    "db9 uses its connection string, not an S3 endpoint",
                )?;
                ensure(
                    self.object_store.credentials_source == CredentialSource::DefaultChain,
                    "objectStore.credentialsSource",
                    "db9 uses DEX_ZD_DB9_CONNECTION_STRING; omit S3 credentialsSource",
                )?;
            }
            ObjectStoreProvider::AzureBlob | ObjectStoreProvider::GoogleCloudStorage => {
                validate_azure_gcs_destination(
                    &PRIMARY_STORE_FIELDS,
                    &AzureGcsDestination {
                        provider: self.object_store.provider,
                        endpoint: &self.object_store.endpoint,
                        is_force_path_style: self.object_store.force_path_style,
                        credentials_source: self.object_store.credentials_source,
                        has_resolved_credentials: match self.object_store.provider {
                            ObjectStoreProvider::AzureBlob => {
                                self.object_store.azure_blob_credentials.is_some()
                            }
                            _ => self.object_store.google_cloud_storage_credentials.is_some(),
                        },
                    },
                )?;
            }
        }
        validate_azure_account(
            PRIMARY_STORE_FIELDS.azure_account,
            self.object_store.provider,
            &self.object_store.azure_account,
        )?;
        self.validate_versioned_store_settings()?;
        if let Some(hard_delete) = &self.object_store.hard_delete_store {
            let provider = hard_delete.effective_provider(self.object_store.provider);
            match provider {
                ObjectStoreProvider::S3
                | ObjectStoreProvider::AliyunOss
                | ObjectStoreProvider::TencentCos => {
                    ensure(
                        !hard_delete.region.trim().is_empty(),
                        "objectStore.hardDeleteStore.region",
                        "must be non-empty",
                    )?;
                    ensure(
                        !hard_delete.bucket.trim().is_empty(),
                        "objectStore.hardDeleteStore.bucket",
                        "must be non-empty",
                    )?;
                    validate_endpoint(
                        "objectStore.hardDeleteStore.endpoint",
                        &hard_delete.endpoint,
                    )?;
                    validate_prefix("objectStore.hardDeleteStore.prefix", &hard_delete.prefix)?;
                    validate_create_only_provider_addressing(
                        provider,
                        (
                            "objectStore.hardDeleteStore.endpoint",
                            &hard_delete.endpoint,
                        ),
                        (
                            "objectStore.hardDeleteStore.forcePathStyle",
                            hard_delete.force_path_style,
                        ),
                    )?;
                    if hard_delete.credentials_source == CredentialSource::Environment {
                        ensure(
                            hard_delete.credentials.is_some(),
                            "objectStore.hardDeleteStore.credentialsSource",
                            "environment credentials must be resolved before serving",
                        )?;
                    }
                }
                ObjectStoreProvider::Db9 => {
                    return Err(ConfigError::Invalid {
                        field: "objectStore.hardDeleteStore.provider",
                        message:
                            "must be s3, aliyunOSS, tencentCOS, azureBlob, or googleCloudStorage"
                                .to_owned(),
                    });
                }
                ObjectStoreProvider::AzureBlob | ObjectStoreProvider::GoogleCloudStorage => {
                    ensure(
                        !hard_delete.bucket.trim().is_empty(),
                        "objectStore.hardDeleteStore.bucket",
                        "must be non-empty",
                    )?;
                    validate_prefix("objectStore.hardDeleteStore.prefix", &hard_delete.prefix)?;
                    validate_azure_gcs_destination(
                        &HARD_DELETE_STORE_FIELDS,
                        &AzureGcsDestination {
                            provider,
                            endpoint: &hard_delete.endpoint,
                            is_force_path_style: hard_delete.force_path_style,
                            credentials_source: hard_delete.credentials_source,
                            has_resolved_credentials: match provider {
                                ObjectStoreProvider::AzureBlob => {
                                    hard_delete.azure_blob_credentials.is_some()
                                }
                                _ => hard_delete.google_cloud_storage_credentials.is_some(),
                            },
                        },
                    )?;
                }
            }
            validate_azure_account(
                HARD_DELETE_STORE_FIELDS.azure_account,
                provider,
                &hard_delete.azure_account,
            )?;
        }
        ensure(
            !self.local_storage.directory.as_os_str().is_empty(),
            "localStorage.directory",
            "must be non-empty",
        )?;
        ensure(
            self.local_storage.block_cache_bytes > 0,
            "localStorage.blockCacheBytes",
            "must be positive",
        )?;
        ensure(
            self.local_storage.max_wal_bytes >= 64 * 1024 * 1024,
            "localStorage.maxWalBytes",
            "must be at least 64 MiB, the default memtable size of one column family",
        )?;
        ensure(
            self.local_storage.write_buffer_bytes >= MIN_WRITE_BUFFER_BYTES,
            "localStorage.writeBufferBytes",
            "must be at least 64 KiB, the RocksDB minimum",
        )?;
        ensure(
            self.local_storage.write_buffer_bytes <= self.local_storage.max_wal_bytes,
            "localStorage.writeBufferBytes",
            "must be no larger than localStorage.maxWalBytes",
        )?;
        // A snapshot uploads each table file as one object, about one memtable in size.
        ensure(
            self.object_store.provider != ObjectStoreProvider::TencentCos
                || self.local_storage.write_buffer_bytes <= MAX_TENCENT_COS_WRITE_BUFFER_BYTES,
            "localStorage.writeBufferBytes",
            "must be at most 1 GiB with objectStore.provider tencentCOS, so every snapshot file \
             stays well below the 5 GiB limit of a Tencent COS appendable object",
        )?;
        ensure(
            self.local_storage
                .max_background_jobs
                .is_none_or(|jobs| (1..=MAX_BACKGROUND_JOBS).contains(&jobs)),
            "localStorage.maxBackgroundJobs",
            "must be between 1 and 1024 when set",
        )?;
        ensure(
            self.local_storage.max_subcompactions > 0,
            "localStorage.maxSubcompactions",
            "must be positive",
        )?;
        if !self.dev.data_directory.as_os_str().is_empty() {
            ensure(
                !self.dev.s3_data_directory.as_os_str().is_empty(),
                "dev.s3DataDirectory",
                "must be set when dev.dataDirectory is set",
            )?;
        }
        Ok(())
    }

    /// Accepts objectStore.versionDiscovery only where a store keeps versions, and only head
    /// where a store is tencentCOS.
    ///
    /// Applies the same provider requirement to the listing read limit.
    fn validate_versioned_store_settings(&self) -> Result<(), ConfigError> {
        let primary = self.object_store.provider;
        let hard_delete = self
            .object_store
            .hard_delete_store
            .as_ref()
            .map(|location| location.effective_provider(primary));
        let providers = [Some(primary), hard_delete];
        let has_tencent_cos = providers.contains(&Some(ObjectStoreProvider::TencentCos));
        let has_versioned_store =
            has_tencent_cos || providers.contains(&Some(ObjectStoreProvider::AliyunOss));
        if let Some(limit) = self.object_store.max_concurrent_version_reads {
            ensure(
                has_versioned_store,
                "objectStore.maxConcurrentVersionReads",
                "must be unset unless objectStore.provider or objectStore.hardDeleteStore.provider \
                 is aliyunOSS or tencentCOS, the providers that keep object versions",
            )?;
            ensure(
                (1..=256).contains(&limit),
                "objectStore.maxConcurrentVersionReads",
                "must be between 1 and 256 when set",
            )?;
        }
        let Some(version_discovery) = self.object_store.version_discovery else {
            return Ok(());
        };
        ensure(
            has_versioned_store,
            "objectStore.versionDiscovery",
            "must be unset unless objectStore.provider or objectStore.hardDeleteStore.provider \
             is aliyunOSS or tencentCOS, the providers that keep object versions",
        )?;
        ensure(
            version_discovery == ObjectStoreVersionDiscovery::Head || !has_tencent_cos,
            "objectStore.versionDiscovery",
            "must be head with tencentCOS, because a Tencent COS listing can repeat an earlier \
             listing for seconds",
        )
    }

    fn validate_commit_and_recovery(&self) -> Result<(), ConfigError> {
        self.commit.validate_batch_timings()?;
        ensure(
            self.commit.max_in_flight > 0,
            "commit.maxInFlight",
            "must be positive",
        )?;
        ensure(
            self.object_store.provider != ObjectStoreProvider::TencentCos
                || self.commit.max_in_flight <= MAX_TENCENT_COS_COMMIT_MAX_IN_FLIGHT,
            "commit.maxInFlight",
            "must be at most 32 with objectStore.provider tencentCOS, because a Tencent COS \
             listing can miss the newest log batches and recovery probes only 32 seqs past it",
        )?;
        ensure(
            self.commit.seal_at_bytes > 0,
            "commit.sealAtBytes",
            "must be positive",
        )?;
        ensure(
            self.commit.multipart_threshold_bytes >= 5 * 1024 * 1024,
            "commit.multipartThresholdBytes",
            "must be at least the 5 MiB S3 multipart part minimum",
        )?;
        ensure(
            self.commit.multipart_threshold_bytes >= self.commit.seal_at_bytes,
            "commit.multipartThresholdBytes",
            "must be no smaller than commit.sealAtBytes",
        )?;
        ensure(
            self.commit.max_batch_records > 0,
            "commit.maxBatchRecords",
            "must be positive",
        )?;
        ensure(
            u64::from(self.commit.max_unapplied_bytes)
                >= self.api.grpc_max_message_bytes.min(MAX_LOG_RECORD_BYTES),
            "commit.maxUnappliedBytes",
            "must be at least the smaller of api.grpcMaxMessageBytes and 32 MiB, the largest log record",
        )?;
        let max_applier_lanes = self.cluster.partition_count.min(MAX_APPLIER_LANES);
        ensure(
            self.commit
                .applier_lanes
                .is_none_or(|lanes| (1..=max_applier_lanes).contains(&lanes)),
            "commit.applierLanes",
            "must be between 1 and the smaller of cluster.partitionCount and 1024 when set",
        )?;
        ensure(
            self.commit.applier_queue_frames > 0,
            "commit.applierQueueFrames",
            "must be positive",
        )?;
        ensure(
            self.lease.duration > Duration::ZERO,
            "lease.duration",
            "must be positive",
        )?;
        ensure(
            self.lease
                .renewal_attempt_timeout
                .is_none_or(|timeout| !timeout.is_zero() && timeout <= self.lease.duration / 3),
            "lease.renewalAttemptTimeout",
            "must be positive and at most one third of lease.duration when set",
        )?;
        ensure(
            self.snapshot.log_threshold_bytes > 0,
            "snapshot.logThresholdBytes",
            "must be positive",
        )?;
        ensure(
            self.snapshot.interval > Duration::ZERO,
            "snapshot.interval",
            "must be positive",
        )?;
        ensure(
            self.snapshot.retained_count > 0,
            "snapshot.retainedCount",
            "must be positive",
        )?;
        ensure(
            self.snapshot.log_deletion_delay > Duration::ZERO,
            "snapshot.logDeletionDelay",
            "must be positive",
        )?;
        ensure(
            (1..=1024).contains(&self.recovery.read_ahead_batches),
            "recovery.readAheadBatches",
            "must be between 1 and 1024",
        )?;
        ensure(
            self.recovery.read_ahead_bytes > 0,
            "recovery.readAheadBytes",
            "must be positive",
        )?;
        ensure(
            !self.recovery.startup_read_retry_budget.is_zero(),
            "recovery.startupReadRetryBudget",
            "must be positive",
        )?;
        // A windowEvents or maxWindowEvents of 0 means unlimited.
        ensure(
            self.history.prune_chunk_size > 0
                && (self.history.window_events == 0
                    || self.history.prune_chunk_size <= self.history.window_events),
            "history.pruneChunkSize",
            "must be positive and, when history.windowEvents is not 0, no larger than it",
        )?;
        ensure(
            self.history.checkpoint_row_write_bytes_threshold > 0,
            "history.checkpointRowWriteBytesThreshold",
            "must be positive",
        )?;
        ensure(
            self.history.checkpoint_command_threshold > 0,
            "history.checkpointCommandThreshold",
            "must be positive",
        )?;
        ensure(
            self.history.time_travel_replay_memory_bytes > 0,
            "history.timeTravelReplayMemoryBytes",
            "must be positive",
        )?;
        ensure(
            (1..=MAX_HISTORY_SEGMENT_TARGET_BYTES).contains(&self.history.segment_target_bytes),
            "history.segmentTargetBytes",
            "must be positive and at most 256 MiB",
        )?;
        // Runs record whole microseconds, and zero would select the 10-minute default.
        ensure(
            self.history.superseded_value_grace_period >= Duration::from_micros(1),
            "history.supersededValueGracePeriod",
            "must be at least 1 microsecond",
        )?;
        ensure(
            (1..=MAX_HISTORY_UPLOAD_CONCURRENCY).contains(&self.history.upload_concurrency),
            "history.uploadConcurrency",
            "must be from 1 to 1024",
        )?;
        ensure(
            (1..=MAX_HISTORY_UPLOAD_CONCURRENCY).contains(&self.history.upload_min_concurrency),
            "history.uploadMinConcurrency",
            "must be from 1 to 1024",
        )?;
        ensure(
            (MIN_HISTORY_UPLOAD_IN_FLIGHT_BYTES..=MAX_HISTORY_UPLOAD_IN_FLIGHT_BYTES)
                .contains(&self.history.upload_max_in_flight_bytes),
            "history.uploadMaxInFlightBytes",
            "must be from 1 MiB to 64 GiB",
        )?;
        ensure(
            (1..=MAX_HISTORY_OBJECT_READ_CONCURRENCY)
                .contains(&self.history.object_read_concurrency),
            "history.objectReadConcurrency",
            "must be from 1 to 1024",
        )?;
        ensure(
            self.history
                .read_cache_directory
                .as_ref()
                .is_none_or(|directory| {
                    !directory
                        .components()
                        .any(|component| component == Component::ParentDir)
                }),
            "history.readCacheDirectory",
            "must not contain .. components",
        )?;
        ensure(
            self.history
                .read_cache_directory
                .as_ref()
                .is_none_or(|directory| {
                    !resolved_path(directory)
                        .starts_with(resolved_path(&self.local_storage.directory))
                }),
            "history.readCacheDirectory",
            "must be outside localStorage.directory, which a local store rebuild moves aside",
        )?;
        ensure(
            self.retention.closed_flow_duration > Duration::ZERO,
            "retention.closedFlowDuration",
            "must be positive",
        )?;
        Ok(())
    }

    fn validate_values_and_api(&self) -> Result<(), ConfigError> {
        ensure(
            self.values.max_value_bytes > 0,
            "values.maxValueBytes",
            "must be positive",
        )?;
        ensure(
            self.values.wire_inline_threshold_bytes < self.values.max_value_bytes,
            "values.wireInlineThresholdBytes",
            "must be smaller than values.maxValueBytes",
        )?;
        ensure(
            self.values.blob_db_min_value_bytes > self.values.wire_inline_threshold_bytes
                && self.values.blob_db_min_value_bytes <= self.values.max_value_bytes,
            "values.blobDbMinValueBytes",
            "must exceed the wire inline threshold and not exceed maxValueBytes",
        )?;
        ensure(
            self.api.listen.port() != 0,
            "api.listen",
            "must bind a nonzero TCP port",
        )?;
        ensure(
            self.api.grpc_max_message_bytes > self.values.max_value_bytes,
            "api.grpcMaxMessageBytes",
            "must exceed values.maxValueBytes for the request envelope",
        )?;
        ensure(
            self.api.max_wait_seconds > 0,
            "api.maxWaitSeconds",
            "must be positive",
        )?;
        ensure(
            self.api.default_rpc_timeout > Duration::ZERO,
            "api.defaultRpcTimeout",
            "must be positive",
        )?;
        Ok(())
    }

    fn validate_matching_and_streams(&self) -> Result<(), ConfigError> {
        ensure(
            self.matching.dispatch_wait > Duration::ZERO,
            "matching.dispatchWait",
            "must be positive",
        )?;
        ensure(
            self.matching.sticky_wait > Duration::ZERO
                && self.matching.sticky_wait <= self.matching.dispatch_wait,
            "matching.stickyWait",
            "must be positive and no greater than matching.dispatchWait",
        )?;
        ensure(
            self.matching.sync_match_wait > Duration::ZERO,
            "matching.syncMatchWait",
            "must be positive",
        )?;
        ensure(
            self.matching.max_concurrent_tasks_cap > 0,
            "matching.maxConcurrentTasksCap",
            "must be positive",
        )?;
        ensure(
            self.matching.max_streams >= self.matching.max_concurrent_tasks_cap,
            "matching.maxStreams",
            "must be at least matching.maxConcurrentTasksCap",
        )?;
        ensure(
            self.matching.max_queue_length > 0,
            "matching.maxQueueLength",
            "must be positive",
        )?;
        ensure(
            self.matching.max_flow_types > 0,
            "matching.maxFlowTypes",
            "must be positive",
        )?;
        ensure(
            self.matching.max_flow_type_length > 0,
            "matching.maxFlowTypeLength",
            "must be positive",
        )?;
        ensure(
            self.flow_definitions.max_definition_bytes > 0,
            "flowDefinitions.maxDefinitionBytes",
            "must be positive",
        )?;
        ensure(
            self.matching.ping_interval > Duration::ZERO,
            "matching.pingInterval",
            "must be positive",
        )?;
        ensure(
            self.matching.unsupported_type_cache_entries > 0,
            "matching.unsupportedTypeCacheEntries",
            "must be positive",
        )?;
        ensure(
            self.stream_store.max_message_bytes > 0,
            "streamStore.maxMessageBytes",
            "must be positive",
        )?;
        ensure(
            (1..=1_000).contains(&self.stream_store.max_read_messages),
            "streamStore.maxReadMessages",
            "must be between 1 and 1000",
        )?;
        ensure(
            (1..=99).contains(&self.stream_store.trim_trigger_percent),
            "streamStore.trimTriggerPercent",
            "must be between 1 and 99",
        )?;
        ensure(
            self.stream_store.trim_target_percent < self.stream_store.trim_trigger_percent,
            "streamStore.trimTargetPercent",
            "must be below streamStore.trimTriggerPercent",
        )?;
        ensure(
            self.stream_store.max_total_bytes > 0,
            "streamStore.maxTotalBytes",
            "must be positive",
        )?;
        ensure(
            self.stream_store.max_stream_capacity_bytes > 0
                && self.stream_store.max_stream_capacity_bytes <= self.stream_store.max_total_bytes,
            "streamStore.maxStreamCapacityBytes",
            "must be positive and at most streamStore.maxTotalBytes",
        )?;
        ensure(
            self.stream_store.background_trim_batch_size > 0,
            "streamStore.backgroundTrimBatchSize",
            "must be positive",
        )?;
        ensure(
            self.stream_store.trim_batch_yield_time > Duration::ZERO,
            "streamStore.trimBatchYieldTime",
            "must be positive",
        )?;
        ensure(
            self.stream_store.trim_workers > 0,
            "streamStore.trimWorkers",
            "must be positive",
        )?;
        Ok(())
    }

    fn validate_search_and_limits(&self) -> Result<(), ConfigError> {
        ensure(
            self.search.builtin_scan_budget_documents > 0,
            "search.builtinScanBudgetDocuments",
            "must be positive",
        )?;
        if self.search.backend == SearchBackend::Paradedb {
            ensure(
                !self.search.parade_db_connection_string.trim().is_empty(),
                "search.paradeDbConnectionString",
                "is required for the paradedb backend",
            )?;
        }
        ensure(
            self.search.parade_db_connection_pool_size > 0,
            "search.paradeDbConnectionPoolSize",
            "must be positive",
        )?;
        ensure(
            !self.search.parade_db_schema.trim().is_empty(),
            "search.paradeDbSchema",
            "must be non-empty",
        )?;
        ensure(
            is_unquoted_identifier(&self.search.parade_db_schema),
            "search.paradeDbSchema",
            "must be an unquoted PostgreSQL identifier of letters, digits, and underscores",
        )?;
        if self.search.backend == SearchBackend::Postgres {
            ensure(
                !self.search.postgres_connection_string.trim().is_empty(),
                "search.postgresConnectionString",
                "is required for the postgres backend",
            )?;
        }
        ensure(
            self.search.postgres_connection_pool_size > 0,
            "search.postgresConnectionPoolSize",
            "must be positive",
        )?;
        ensure(
            !self.search.postgres_schema.trim().is_empty(),
            "search.postgresSchema",
            "must be non-empty",
        )?;
        ensure(
            is_unquoted_identifier(&self.search.postgres_schema),
            "search.postgresSchema",
            "must be an unquoted PostgreSQL identifier of letters, digits, and underscores",
        )?;
        ensure(
            self.search.read_your_writes_wait > Duration::ZERO,
            "search.readYourWritesWait",
            "must be positive",
        )?;
        ensure(
            self.search.outbox_batch_size > 0,
            "search.outboxBatchSize",
            "must be positive",
        )?;
        ensure(
            self.search.outbox_poll_interval > Duration::ZERO,
            "search.outboxPollInterval",
            "must be positive",
        )?;
        ensure(
            self.search.outbox_ack_interval > Duration::ZERO,
            "search.outboxAckInterval",
            "must be positive",
        )?;
        ensure(
            self.search.outbox_max_ack_entries >= self.search.outbox_batch_size,
            "search.outboxMaxAckEntries",
            "must be at least search.outboxBatchSize",
        )?;
        ensure(
            self.limits.max_flow_state_bytes >= self.values.max_value_bytes,
            "limits.maxFlowStateBytes",
            "must hold at least one maximum-sized value",
        )?;
        ensure(
            self.limits.max_channel_messages > 0,
            "limits.maxChannelMessages",
            "must be positive",
        )?;
        ensure(
            self.limits.max_concurrent_steps_per_flow > 0,
            "limits.maxConcurrentStepsPerFlow",
            "must be positive",
        )?;
        ensure(
            self.limits.max_speculative_commands_per_flow > 0,
            "limits.maxSpeculativeCommandsPerFlow",
            "must be positive",
        )?;
        ensure(
            self.limits.max_speculative_bytes_per_node >= self.values.max_value_bytes,
            "limits.maxSpeculativeBytesPerNode",
            "must hold at least one maximum-sized value",
        )?;
        ensure(
            self.limits.max_blocking_state_reads > 0,
            "limits.maxBlockingStateReads",
            "must be positive",
        )?;
        ensure(
            self.limits.max_long_poll_waiters_per_node > 0,
            "limits.maxLongPollWaitersPerNode",
            "must be positive",
        )?;
        ensure(
            self.limits.max_long_poll_waiters_per_flow > 0
                && self.limits.max_long_poll_waiters_per_flow
                    <= self.limits.max_long_poll_waiters_per_node,
            "limits.maxLongPollWaitersPerFlow",
            "must be positive and no greater than the node limit",
        )?;
        ensure(
            self.limits.max_in_flight_rpcs_per_node > 0,
            "limits.maxInFlightRpcsPerNode",
            "must be positive",
        )?;
        ensure(
            self.limits.max_request_ids_per_run > 0,
            "limits.maxRequestIdsPerRun",
            "must be positive",
        )?;
        ensure(
            self.limits.max_flow_id_bytes > 0,
            "limits.maxFlowIdBytes",
            "must be positive",
        )?;
        ensure(
            self.limits.max_child_flow_result_bytes > 0,
            "limits.maxChildFlowResultBytes",
            "must be positive",
        )?;
        Ok(())
    }
}

/// Returns `path` absolute, with its deepest existing ancestor resolved through symlinks and
/// the remaining components applied lexically, so aliases of one directory compare equal.
fn resolved_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        // Without a current directory, relative paths still compare among themselves.
        std::env::current_dir()
            .map_or_else(|_| path.to_path_buf(), |directory| directory.join(path))
    };
    for ancestor in absolute.ancestors() {
        let (Ok(mut resolved), Ok(rest)) =
            (ancestor.canonicalize(), absolute.strip_prefix(ancestor))
        else {
            continue;
        };
        for component in rest.components() {
            match component {
                Component::ParentDir => {
                    resolved.pop();
                }
                Component::CurDir => {}
                other => resolved.push(other),
            }
        }
        return resolved;
    }
    absolute
}

fn ensure(
    is_condition_met: bool,
    field: &'static str,
    message: &'static str,
) -> Result<(), ConfigError> {
    if is_condition_met {
        Ok(())
    } else {
        Err(ConfigError::Invalid {
            field,
            message: message.to_owned(),
        })
    }
}

fn validate_endpoint(field: &'static str, endpoint: &str) -> Result<(), ConfigError> {
    ensure(
        endpoint.is_empty()
            || ((endpoint.starts_with("http://") || endpoint.starts_with("https://"))
                && !endpoint.chars().any(char::is_whitespace)),
        field,
        "must be an HTTP(S) URL without whitespace",
    )
}

/// Checks the addressing of aliyunOSS and tencentCOS; other providers pass unchecked.
fn validate_create_only_provider_addressing(
    provider: ObjectStoreProvider,
    endpoint: (&'static str, &str),
    path_style: (&'static str, bool),
) -> Result<(), ConfigError> {
    match provider {
        ObjectStoreProvider::AliyunOss => validate_aliyun_oss_addressing(endpoint, path_style),
        ObjectStoreProvider::TencentCos => validate_tencent_cos_addressing(endpoint, path_style),
        ObjectStoreProvider::S3
        | ObjectStoreProvider::Db9
        | ObjectStoreProvider::AzureBlob
        | ObjectStoreProvider::GoogleCloudStorage => Ok(()),
    }
}

/// Tencent COS has no AWS endpoint resolution and rejects path-style requests.
fn validate_tencent_cos_addressing(
    (endpoint_field, endpoint): (&'static str, &str),
    (path_style_field, is_force_path_style): (&'static str, bool),
) -> Result<(), ConfigError> {
    ensure(
        !endpoint.is_empty(),
        endpoint_field,
        "tencentCOS requires the S3-compatible endpoint of the bucket's region, such as \
         https://cos.ap-guangzhou.myqcloud.com",
    )?;
    ensure(
        !is_force_path_style,
        path_style_field,
        "tencentCOS accepts only virtual-hosted-style requests; remove forcePathStyle",
    )
}

/// Aliyun OSS has no AWS endpoint resolution and rejects path-style requests.
fn validate_aliyun_oss_addressing(
    (endpoint_field, endpoint): (&'static str, &str),
    (path_style_field, is_force_path_style): (&'static str, bool),
) -> Result<(), ConfigError> {
    ensure(
        !endpoint.is_empty(),
        endpoint_field,
        "aliyunOSS requires the S3-compatible endpoint of the bucket's region, such as \
         https://s3.oss-cn-hangzhou.aliyuncs.com",
    )?;
    ensure(
        !is_force_path_style,
        path_style_field,
        "aliyunOSS accepts only virtual-hosted-style requests; remove forcePathStyle",
    )
}

fn validate_prefix(field: &'static str, prefix: &str) -> Result<(), ConfigError> {
    ensure(!prefix.starts_with('/'), field, "must not begin with '/'")
}

/// YAML paths of one object-store destination's fields, for error messages.
struct ObjectStoreFieldPaths {
    endpoint: &'static str,
    force_path_style: &'static str,
    azure_account: &'static str,
    credentials_source: &'static str,
}

const PRIMARY_STORE_FIELDS: ObjectStoreFieldPaths = ObjectStoreFieldPaths {
    endpoint: "objectStore.endpoint",
    force_path_style: "objectStore.forcePathStyle",
    azure_account: "objectStore.azureAccount",
    credentials_source: "objectStore.credentialsSource",
};

const HARD_DELETE_STORE_FIELDS: ObjectStoreFieldPaths = ObjectStoreFieldPaths {
    endpoint: "objectStore.hardDeleteStore.endpoint",
    force_path_style: "objectStore.hardDeleteStore.forcePathStyle",
    azure_account: "objectStore.hardDeleteStore.azureAccount",
    credentials_source: "objectStore.hardDeleteStore.credentialsSource",
};

/// The settings of an azureBlob or googleCloudStorage destination that validation checks.
struct AzureGcsDestination<'a> {
    provider: ObjectStoreProvider,
    endpoint: &'a str,
    is_force_path_style: bool,
    credentials_source: CredentialSource,
    has_resolved_credentials: bool,
}

fn validate_azure_gcs_destination(
    fields: &ObjectStoreFieldPaths,
    destination: &AzureGcsDestination<'_>,
) -> Result<(), ConfigError> {
    let provider_name = match destination.provider {
        ObjectStoreProvider::AzureBlob => "azureBlob",
        _ => "googleCloudStorage",
    };
    if !destination.endpoint.is_empty() {
        return Err(ConfigError::Invalid {
            field: fields.endpoint,
            message: format!("{provider_name} uses the cloud's public endpoint; remove endpoint"),
        });
    }
    ensure(
        !destination.is_force_path_style,
        fields.force_path_style,
        "applies only to s3",
    )?;
    if destination.credentials_source == CredentialSource::Anonymous {
        return Err(ConfigError::Invalid {
            field: fields.credentials_source,
            message: format!("{provider_name} needs credentials; use defaultChain or environment"),
        });
    }
    ensure(
        destination.has_resolved_credentials,
        fields.credentials_source,
        "credentials must be resolved before serving",
    )
}

/// Requires a valid storage account name for azureBlob and none for other providers.
fn validate_azure_account(
    field: &'static str,
    provider: ObjectStoreProvider,
    azure_account: &str,
) -> Result<(), ConfigError> {
    if provider != ObjectStoreProvider::AzureBlob {
        return ensure(azure_account.is_empty(), field, "applies only to azureBlob");
    }
    ensure(
        (3..=24).contains(&azure_account.len())
            && azure_account
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()),
        field,
        "azureBlob needs the storage account name: 3-24 lowercase letters and digits",
    )
}

/// The schema goes into a `search_path` connection option, which splits on commas and spaces.
fn is_unquoted_identifier(name: &str) -> bool {
    let mut characters = name.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && characters.all(|character| character.is_ascii_alphanumeric() || character == '_')
}
