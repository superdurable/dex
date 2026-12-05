// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::fmt;
use std::net::SocketAddr;
use std::num::NonZeroU32;
use std::path::PathBuf;

use dexzd_object_store::{
    AzureBlobCredentials, GoogleCloudStorageCredentials, VersionDiscovery,
    VersionedObjectStoreConfig,
};
use serde::{Deserialize, Serialize};

use super::result_loss_config::WorkerResultLossConfig;

/// Chooses how S3 credentials are supplied without putting secrets in YAML.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CredentialSource {
    /// Default; AWS SDK resolves credentials from its configured provider chain.
    #[default]
    DefaultChain,
    /// Read an access key ID and secret from documented DEX_ZD_* environment variables.
    Environment,
    /// Send unsigned requests, suitable only for an embedded local S3 mock.
    Anonymous,
}

/// Static S3 credentials read from the environment after YAML loading.
#[derive(Clone, PartialEq, Eq)]
pub struct ObjectStoreCredentials {
    /// Access key ID from the selected environment variable.
    pub access_key_id: String,
    /// Secret access key from the selected environment variable.
    pub secret_access_key: String,
    /// Optional session token from the selected environment variable.
    pub session_token: Option<String>,
}

impl fmt::Debug for ObjectStoreCredentials {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("ObjectStoreCredentials([redacted])")
    }
}

/// Selects the durable provider; existing configurations keep S3.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ObjectStoreProvider {
    /// Default; Amazon S3 or a compatible endpoint.
    #[default]
    S3,
    /// Transactional SQL objects stored in db9.
    Db9,
    /// Aliyun OSS through its S3-compatible endpoint, with versioned objects for replaced keys.
    #[serde(rename = "aliyunOSS")]
    AliyunOss,
    /// Tencent COS through its S3-compatible endpoint, with versioned objects for replaced keys.
    #[serde(rename = "tencentCOS")]
    TencentCos,
    /// Azure Blob Storage through its native API; `bucket` names the container.
    #[serde(rename = "azureBlob")]
    AzureBlob,
    /// Google Cloud Storage through its native API.
    #[serde(rename = "googleCloudStorage")]
    GoogleCloudStorage,
}

/// How an aliyunOSS or tencentCOS store finds the newest version of a replaced object.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ObjectStoreVersionDiscovery {
    /// A listing names the newest version; it needs listings that show each write at once.
    List,
    /// HEAD requests past a listed or recently read version find the newest one.
    Head,
}

impl ObjectStoreProvider {
    /// Returns the YAML spelling of the provider.
    pub fn yaml_name(self) -> &'static str {
        match self {
            Self::S3 => "s3",
            Self::Db9 => "db9",
            Self::AliyunOss => "aliyunOSS",
            Self::TencentCos => "tencentCOS",
            Self::AzureBlob => "azureBlob",
            Self::GoogleCloudStorage => "googleCloudStorage",
        }
    }
}

/// Credentials resolved outside YAML and omitted from diagnostics.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Db9ConnectionString(pub String);

impl fmt::Debug for Db9ConnectionString {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Db9ConnectionString([redacted])")
    }
}

/// Names the durable object destination used by command logs and snapshots.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ObjectStoreConfig {
    /// Defaults to s3; db9 selects transactional PostgreSQL-compatible storage, aliyunOSS selects
    /// Aliyun OSS through its S3-compatible endpoint with virtual-hosted addressing, and azureBlob
    /// or googleCloudStorage selects that cloud's native API. tencentCOS selects Tencent COS
    /// through its S3-compatible endpoint with virtual-hosted addressing; create-only writes use
    /// AppendObject, so each object holds at most 5 GiB. aliyunOSS and tencentCOS require
    /// endpoint and reject forcePathStyle. Existing data cannot switch providers.
    pub provider: ObjectStoreProvider,
    /// Defaults to empty; resolved from DEX_ZD_DB9_CONNECTION_STRING, never serialized.
    #[serde(skip)]
    pub db9_connection_string: Db9ConnectionString,
    /// Defaults to eight; maximum concurrent db9 transactions, from one to 64.
    pub db9_pool_size: usize,
    /// Defaults to ten seconds; deadline per db9 SQL request.
    #[serde(with = "humantime_serde")]
    pub db9_request_timeout: std::time::Duration,
    /// Defaults to empty; use AWS endpoint resolution, or set an HTTP(S) base URL for an S3-compatible store.
    /// Dev and local modes set 127.0.0.1:0 until startup replaces it with the bound embedded S3 address.
    /// The server connects to this endpoint; it does not advertise it.
    pub endpoint: String,
    /// Defaults to us-east-1; region used for bucket lookup and request signing. Only s3, aliyunOSS, and tencentCOS use it.
    pub region: String,
    /// Defaults to empty and must be set before serving; bucket containing cluster manifests, logs, and snapshots.
    /// For azureBlob it names the container.
    pub bucket: String,
    /// Defaults to empty; the storage account name, required for azureBlob and rejected otherwise.
    pub azure_account: String,
    /// Defaults to empty; prepended to every durable object key and must not begin with a slash.
    pub prefix: String,
    /// Defaults to false; use path-style bucket addressing when an S3-compatible endpoint requires it.
    pub force_path_style: bool,
    /// Defaults to defaultChain; environment reads DEX_ZD_OBJECT_STORE_ACCESS_KEY_ID, DEX_ZD_OBJECT_STORE_SECRET_ACCESS_KEY, and optional DEX_ZD_OBJECT_STORE_SESSION_TOKEN.
    /// For azureBlob, environment reads the account key from DEX_ZD_OBJECT_STORE_AZURE_ACCOUNT_KEY,
    /// and defaultChain uses a service principal or workload identity from AZURE_* variables, else
    /// a managed identity. For googleCloudStorage, environment reads a service account key file path
    /// from DEX_ZD_OBJECT_STORE_GCS_SERVICE_ACCOUNT_KEY_PATH, and defaultChain uses application
    /// default credentials. Neither cloud accepts anonymous.
    pub credentials_source: CredentialSource,
    /// Defaults to none; when present, hard-delete values use this separate destination instead of the primary bucket and prefix.
    pub hard_delete_store: Option<ObjectStoreLocationConfig>,
    /// Defaults to none, which means list for aliyunOSS and head for tencentCOS. It selects how
    /// every aliyunOSS or tencentCOS store of the node, primary or hardDeleteStore, finds the
    /// newest version of a replaced object. list reads a listing. head reads single objects
    /// only, so a listing that lags behind writes cannot make it wrong. tencentCOS rejects
    /// list, and other providers reject any value. A head store marks its prefix at startup; a
    /// list store refuses a marked prefix, and a head store refuses versions written by list.
    pub version_discovery: Option<ObjectStoreVersionDiscovery>,
    /// Defaults to 16; bounds concurrent newest-version reads per listing on versioned stores (1 to 256).
    pub max_concurrent_version_reads: Option<u32>,
    /// Defaults to none; runtime credentials resolved from environment when credentialsSource is environment, never serialized.
    #[serde(skip)]
    pub credentials: Option<ObjectStoreCredentials>,
    /// Defaults to none; azureBlob credentials resolved from the environment, never serialized.
    #[serde(skip)]
    pub azure_blob_credentials: Option<AzureBlobCredentials>,
    /// Defaults to none; googleCloudStorage credentials resolved from the environment, never serialized.
    #[serde(skip)]
    pub google_cloud_storage_credentials: Option<GoogleCloudStorageCredentials>,
}

impl Default for ObjectStoreConfig {
    fn default() -> Self {
        Self {
            provider: ObjectStoreProvider::S3,
            db9_connection_string: Db9ConnectionString::default(),
            db9_pool_size: 8,
            db9_request_timeout: std::time::Duration::from_secs(10),
            endpoint: String::new(),
            region: "us-east-1".to_owned(),
            bucket: String::new(),
            azure_account: String::new(),
            prefix: String::new(),
            force_path_style: false,
            credentials_source: CredentialSource::DefaultChain,
            hard_delete_store: None,
            version_discovery: None,
            max_concurrent_version_reads: None,
            credentials: None,
            azure_blob_credentials: None,
            google_cloud_storage_credentials: None,
        }
    }
}

impl ObjectStoreConfig {
    pub(crate) fn versioned_store_config_for(
        &self,
        provider: ObjectStoreProvider,
    ) -> VersionedObjectStoreConfig {
        let defaults = VersionedObjectStoreConfig::new(self.version_discovery_for(provider));
        let Some(limit) = self.max_concurrent_version_reads else {
            return defaults;
        };
        VersionedObjectStoreConfig {
            max_concurrent_version_reads: NonZeroU32::new(limit)
                .expect("validation requires a positive read limit"),
            ..defaults
        }
    }

    /// Returns how a store of `provider` finds the newest version of a replaced object: head
    /// for tencentCOS, and the configured value or list for aliyunOSS. Other providers keep no
    /// versions and get list, which they ignore.
    pub fn version_discovery_for(&self, provider: ObjectStoreProvider) -> VersionDiscovery {
        match (provider, self.version_discovery) {
            (ObjectStoreProvider::TencentCos, _)
            | (ObjectStoreProvider::AliyunOss, Some(ObjectStoreVersionDiscovery::Head)) => {
                VersionDiscovery::HeadProbing
            }
            _ => VersionDiscovery::Listing,
        }
    }
}

/// Selects an optional, independent destination for hard-delete values.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ObjectStoreLocationConfig {
    /// Defaults to none, which uses aliyunOSS or tencentCOS when the primary store does and s3
    /// otherwise. s3, aliyunOSS, tencentCOS, azureBlob, or googleCloudStorage selects that
    /// provider; db9 is rejected.
    pub provider: Option<ObjectStoreProvider>,
    /// Defaults to empty; uses AWS endpoint resolution for this destination when omitted.
    /// The server connects to this HTTP(S) endpoint; it does not bind or advertise it.
    pub endpoint: String,
    /// Defaults to us-east-1; region for this hard-delete destination's requests.
    pub region: String,
    /// Defaults to empty and must be set when this destination is configured; the container for azureBlob.
    pub bucket: String,
    /// Defaults to empty; the storage account name, required for azureBlob and rejected otherwise.
    pub azure_account: String,
    /// Defaults to empty; prefix for hard-delete objects, with no leading slash.
    pub prefix: String,
    /// Defaults to false; use path-style bucket addressing for this destination.
    pub force_path_style: bool,
    /// Defaults to defaultChain; environment reads DEX_ZD_HARD_DELETE_STORE_ACCESS_KEY_ID, DEX_ZD_HARD_DELETE_STORE_SECRET_ACCESS_KEY, and optional DEX_ZD_HARD_DELETE_STORE_SESSION_TOKEN.
    /// For azureBlob, environment reads DEX_ZD_HARD_DELETE_STORE_AZURE_ACCOUNT_KEY; for
    /// googleCloudStorage, it reads DEX_ZD_HARD_DELETE_STORE_GCS_SERVICE_ACCOUNT_KEY_PATH. defaultChain
    /// works as it does for the primary store.
    pub credentials_source: CredentialSource,
    /// Defaults to none; runtime credentials resolved from environment when credentialsSource is environment, never serialized.
    #[serde(skip)]
    pub credentials: Option<ObjectStoreCredentials>,
    /// Defaults to none; azureBlob credentials resolved from the environment, never serialized.
    #[serde(skip)]
    pub azure_blob_credentials: Option<AzureBlobCredentials>,
    /// Defaults to none; googleCloudStorage credentials resolved from the environment, never serialized.
    #[serde(skip)]
    pub google_cloud_storage_credentials: Option<GoogleCloudStorageCredentials>,
}

impl ObjectStoreLocationConfig {
    /// Returns the provider of this destination: the configured one, or else aliyunOSS or
    /// tencentCOS when the primary store uses it and s3 otherwise.
    pub fn effective_provider(&self, primary: ObjectStoreProvider) -> ObjectStoreProvider {
        self.provider.unwrap_or(match primary {
            ObjectStoreProvider::AliyunOss => ObjectStoreProvider::AliyunOss,
            ObjectStoreProvider::TencentCos => ObjectStoreProvider::TencentCos,
            _ => ObjectStoreProvider::S3,
        })
    }
}

impl Default for ObjectStoreLocationConfig {
    fn default() -> Self {
        Self {
            provider: None,
            endpoint: String::new(),
            region: "us-east-1".to_owned(),
            bucket: String::new(),
            azure_account: String::new(),
            prefix: String::new(),
            force_path_style: false,
            credentials_source: CredentialSource::DefaultChain,
            credentials: None,
            azure_blob_credentials: None,
            google_cloud_storage_credentials: None,
        }
    }
}

/// Configures the rebuildable local RocksDB cache.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalStorageConfig {
    /// Defaults to empty and must be set before serving; directory for RocksDB data that can be rebuilt from snapshots and logs.
    pub directory: PathBuf,
    /// Defaults to 256 MiB; memory reserved for the RocksDB block cache.
    pub block_cache_bytes: u64,
    /// Defaults to 256 MiB; total size of the RocksDB write-ahead log files kept in the directory.
    /// Beyond it, RocksDB flushes the column families whose memtables keep the oldest log file, so
    /// the file can be deleted. Lower values bound disk use more tightly at the cost of more, smaller
    /// flushes. Must be at least 64 MiB, the default memtable size (writeBufferBytes) of one
    /// column family. Without this cap, a column family with few writes keeps every log file until
    /// they reach four times the memtable budget of all column families, about 3 GiB at the default
    /// writeBufferBytes. Must also be at least writeBufferBytes.
    pub max_wal_bytes: u64,
    /// Defaults to 64 MiB, the RocksDB default; size of one memtable of each column family.
    /// RocksDB keeps up to two memtables for each of the six column families, so memtables can
    /// use 12 times this value (768 MiB at the default) on top of blockCacheBytes. Larger values
    /// flush less often and absorb longer write bursts. maxWalBytes forces flushes once the
    /// write-ahead log reaches it, so raising this value usually requires raising maxWalBytes too.
    /// Must be between 64 KiB, the RocksDB minimum, and maxWalBytes. With objectStore.provider
    /// tencentCOS it must be at most 1 GiB, because each snapshot file is one appendable object of
    /// at most 5 GiB.
    pub write_buffer_bytes: u64,
    /// Defaults to None, which uses half the CPUs available to the process, at least 2 (the
    /// RocksDB default) and at most 1024. If the CPU count cannot be read, None uses 2. Most
    /// RocksDB flushes and compactions that run at once; RocksDB starts background threads to
    /// match. An explicit value must be between 1 and 1024.
    pub max_background_jobs: Option<u32>,
    /// Defaults to 1, the RocksDB default; number of threads one compaction may split into.
    /// Values above 1 let a large level-0 to level-1 compaction use several background jobs, which
    /// can reduce write stalls under sustained writes. Must be positive.
    pub max_subcompactions: u32,
    /// Defaults to 16 MiB; once startup replays at least this many bytes of log records, the node
    /// compacts every RocksDB column family on a background thread while it serves. Replay writes
    /// about five bytes of write-ahead log per record byte, so the default compacts once replay has
    /// left about 80 MiB of log. Any value is valid; 0 compacts after every startup. Compaction
    /// flushes the memtables, which releases the write-ahead log, and drops overwritten and deleted
    /// entries. Expected disk use: about the live data size right after the compaction; otherwise
    /// at most the live data plus maxWalBytes plus level-0 files that RocksDB has not compacted yet
    /// (at most four files per column family, each about writeBufferBytes, 64 MiB by default).
    /// Graceful shutdown stops a running compaction.
    pub compact_after_replay_bytes: u64,
    /// Defaults to 1; number of set-aside local stores kept for diagnosis. When the local store is
    /// corrupt, is missing files, has an incompatible format, or cannot be updated from the
    /// retained log, the node renames the directory to a sibling named `<directory>.discarded-<uuidv7>` and rebuilds it.
    /// Other open errors, such as a RocksDB lock that another process holds, fail startup and
    /// leave the directory in place. After every successful start, the node deletes all but the
    /// newest set-aside stores of that directory and logs each deleted path. The copy that the
    /// current start set aside always counts as the newest. Any value is valid; 0 keeps none, so
    /// even a copy of a store newer than the recorded metadata is deleted at once. After a
    /// successful start, the volume holds at most this many old copies. A start that sets the
    /// store aside holds one more until it succeeds, and each start that fails after setting the
    /// store aside adds a copy until one succeeds. A failed deletion logs a warning and never
    /// fails startup.
    pub retained_set_aside_store_count: u32,
}

impl Default for LocalStorageConfig {
    fn default() -> Self {
        Self {
            directory: PathBuf::new(),
            block_cache_bytes: 256 * 1024 * 1024,
            max_wal_bytes: 256 * 1024 * 1024,
            write_buffer_bytes: 64 * 1024 * 1024,
            max_background_jobs: None,
            max_subcompactions: 1,
            compact_after_replay_bytes: 16 * 1024 * 1024,
            retained_set_aside_store_count: 1,
        }
    }
}

/// The RocksDB default number of background jobs, and the lower bound of the CPU-based default.
const MIN_DEFAULT_BACKGROUND_JOBS: u32 = 2;

/// Most RocksDB background jobs; RocksDB starts one thread per job when it opens.
pub(crate) const MAX_BACKGROUND_JOBS: u32 = 1024;

/// Smallest memtable that RocksDB accepts without raising it.
pub(crate) const MIN_WRITE_BUFFER_BYTES: u64 = 64 * 1024;

/// Largest memtable with tencentCOS, a fifth of the 5 GiB appendable object limit.
pub(crate) const MAX_TENCENT_COS_WRITE_BUFFER_BYTES: u64 = 1024 * 1024 * 1024;

/// Most concurrent log batch writes with tencentCOS; recovery probes this many seqs past a listing.
pub(crate) const MAX_TENCENT_COS_COMMIT_MAX_IN_FLIGHT: u32 = 32;

impl LocalStorageConfig {
    /// Returns `maxBackgroundJobs` when set. Otherwise returns half of `available_cpus`, from 2
    /// to 1024; an unknown CPU count (`None`) returns 2.
    pub fn effective_max_background_jobs(&self, available_cpus: Option<u32>) -> u32 {
        self.max_background_jobs.unwrap_or_else(|| {
            available_cpus
                .map_or(MIN_DEFAULT_BACKGROUND_JOBS, |cpus| cpus / 2)
                .clamp(MIN_DEFAULT_BACKGROUND_JOBS, MAX_BACKGROUND_JOBS)
        })
    }
}

/// Selects fsync behavior for the embedded S3 emulator.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, clap::ValueEnum)]
#[serde(rename_all = "camelCase")]
pub enum DevDurabilityMode {
    /// Default; flushes each acknowledged write with fsync, so even a host crash or power loss loses nothing.
    #[default]
    Strict,
    /// Writes every acknowledged write to its files without fsync, so only a host crash can lose it.
    ProcessCrashSafe,
    /// Holds writes in memory until a graceful stop; after an abrupt exit, starts fail until data is deleted.
    Relaxed,
}

impl DevDurabilityMode {
    /// Returns the YAML spelling of the mode.
    pub fn yaml_name(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::ProcessCrashSafe => "processCrashSafe",
            Self::Relaxed => "relaxed",
        }
    }
}

/// Holds paths and durability for the single-node `dev` and `local` commands.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct DevConfig {
    /// Defaults to empty until --data-dir is supplied; parent directory for embedded S3 and local storage.
    pub data_directory: PathBuf,
    /// Defaults to empty until --data-dir is supplied; embedded S3 files are placed under <data-dir>/s3.
    pub s3_data_directory: PathBuf,
    /// Defaults to strict, which survives a host crash; processCrashSafe survives only a process kill.
    pub durability_mode: DevDurabilityMode,
    /// Defaults to none; optional directory that also receives dex-server-zd.log.
    pub log_directory: Option<PathBuf>,
    /// Defaults to none, which serves no application bucket. Only `--application-s3-listen` and
    /// `--application-s3-bucket` set it; YAML cannot.
    #[serde(skip)]
    pub application_s3: Option<ApplicationS3Config>,
    /// Defaults to dropping no Worker result. Only the `dex-server-zd dev` flags
    /// `--inject-step-result-loss`, `--inject-rpc-result-loss`, and `--inject-result-loss-seed`
    /// set it; YAML cannot, so `local` and `serve` never drop results.
    #[serde(skip)]
    pub worker_result_loss: WorkerResultLossConfig,
}

impl Default for DevConfig {
    fn default() -> Self {
        Self {
            data_directory: PathBuf::new(),
            s3_data_directory: PathBuf::new(),
            durability_mode: DevDurabilityMode::default(),
            log_directory: None,
            application_s3: None,
            worker_result_loss: WorkerResultLossConfig::default(),
        }
    }
}

/// An application bucket that `dev` or `local` serves from its own store and loopback address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApplicationS3Config {
    /// Loopback address of the bucket's plaintext S3 endpoint, from `--application-s3-listen`.
    /// Clients use path-style URLs, such as `http://127.0.0.1:8803/<bucket>/<key>`, and any
    /// credentials. No default; it is set only together with the bucket.
    pub listen: SocketAddr,
    /// Bucket name, from `--application-s3-bucket`; created at startup when missing. No default.
    pub bucket: String,
    /// Always `<data-dir>/application-s3`, so the bucket keeps its objects across restarts.
    pub data_directory: PathBuf,
}
