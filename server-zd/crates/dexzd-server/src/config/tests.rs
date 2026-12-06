// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

#![cfg(test)]

use std::fs;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dexzd_engine::{EffectsConfig, HistoryUploadLimits, LocalStoreConfig};
use dexzd_metrics::MetricsLevel;
use dexzd_object_store::{ListingConsistency, VersionDiscovery};

use super::engine_config::SERVE_HISTORY_WINDOW_EVENTS;
use super::{
    AttributeStoreColumnNaming, AttributeStoreType, Config, ConfigError, CredentialSource,
    DevDurabilityMode, HistoryConfig, LifecycleConfig, ObjectStoreLocationConfig,
    ObjectStoreProvider, ObjectStoreVersionDiscovery, SearchBackend, StandbyMode,
    StreamStoreBackend, dsn_environment_variable,
};
use crate::DevCommandOptions;
use crate::component_configs::ComponentConfigs;

type InvalidConfigCase = (&'static str, fn(&mut Config));
type InvalidBuiltConfigCase = (&'static str, fn() -> Config);

fn valid_config() -> Config {
    let mut configuration = Config::default();
    configuration.cluster.node_id = "node-a".to_owned();
    configuration.object_store.bucket = "dex-test".to_owned();
    configuration.local_storage.directory = PathBuf::from("/tmp/dexzd-test-store");
    configuration
}

#[test]
fn example_declares_every_default_key_and_value() {
    let sample = include_str!("../../../../config/dex-server-zd.example.yaml");
    let parsed_directory = Config::parse_yaml("history:\n  readCacheDirectory: /cache/history\n")
        .expect("parse the history read cache directory");
    let mut with_directory = valid_config();
    with_directory.history.read_cache_directory = parsed_directory.history.read_cache_directory;
    assert_eq!(
        ComponentConfigs::from_config(&with_directory, false)
            .expect("component config")
            .history_reads
            .read_cache_directory,
        Some(std::path::PathBuf::from("/cache/history"))
    );
    let parsed = Config::parse_yaml(sample).expect("sample YAML must parse");
    assert_eq!(parsed, Config::default());
    let declared: serde_yaml_ng::Value =
        serde_yaml_ng::from_str(sample).expect("sample YAML value");
    let expected = serde_yaml_ng::to_value(Config::default()).expect("default YAML value");
    assert_same_yaml_keys(&declared, &expected);
    assert_eq!(parsed.cluster.partition_count, 1024);
    assert_eq!(parsed.commit.batch_window, Duration::from_millis(20));
    assert_eq!(parsed.values.wire_inline_threshold_bytes, 100);
    assert_eq!(parsed.values.max_value_bytes, 16 * 1024 * 1024);
    assert_eq!(parsed.api.grpc_max_message_bytes, 32 * 1024 * 1024);
    assert_eq!(parsed.api.max_wait_seconds, 60);
    assert!(parsed.metrics.listen.is_empty());
    assert_eq!(parsed.metrics.level, MetricsLevel::Advanced);
    assert_eq!(parsed.matching.dispatch_wait, Duration::from_secs(10));
    assert_eq!(parsed.stream_store.backend, StreamStoreBackend::Memory);
    assert_eq!(
        parsed.stream_store.trim_batch_yield_time,
        Duration::from_millis(1)
    );
}

fn assert_same_yaml_keys(declared: &serde_yaml_ng::Value, expected: &serde_yaml_ng::Value) {
    if let (serde_yaml_ng::Value::Mapping(declared), serde_yaml_ng::Value::Mapping(expected)) =
        (declared, expected)
    {
        assert_eq!(declared.len(), expected.len());
        for (key, expected_value) in expected {
            let declared_value = declared.get(key).expect("sample must declare every key");
            assert_same_yaml_keys(declared_value, expected_value);
        }
    }
}

#[test]
fn yaml_overrides_sections_and_rejects_unknown_keys() {
    let parsed = Config::parse_yaml("cluster:\n  nodeId: node-a\nobjectStore:\n  bucket: dex-test\nlocalStorage:\n  directory: /tmp/dexzd\napi:\n  maxWaitSeconds: 60\nmatching:\n  dispatchWait: 12s\n  stickyWait: 4s\nvalues:\n  maxValueBytes: 20000000\nsearch:\n  backend: paradedb\n  paradeDbConnectionString: postgres://localhost/dex\n")
        .expect("valid YAML override");
    assert_eq!(parsed.matching.dispatch_wait, Duration::from_secs(12));
    assert_eq!(parsed.matching.sticky_wait, Duration::from_secs(4));
    assert_eq!(parsed.values.max_value_bytes, 20_000_000);
    assert_eq!(parsed.api.max_wait_seconds, 60);
    assert_eq!(parsed.search.backend, SearchBackend::Paradedb);
    assert!(!format!("{parsed:?}").contains("postgres://localhost/dex"));
    let serialized = serde_yaml_ng::to_string(&parsed).expect("serialize redacted config");
    assert!(!serialized.contains("postgres://localhost/dex"));
    assert!(serialized.contains("[redacted]"));
    parsed.validate().expect("complete YAML configuration");

    for yaml in [
        "unexpected: true",
        "matching:\n  dispachWait: 10s",
        "values:\n  maxValueBytes: -1",
        "api:\n  maxWaitSeconds: 60s",
    ] {
        assert!(
            matches!(Config::parse_yaml(yaml), Err(ConfigError::Yaml { .. })),
            "{yaml}"
        );
    }
}

#[test]
fn blocking_state_read_limit_parses_defaults_and_rejects_zero() {
    assert_eq!(Config::default().limits.max_blocking_state_reads, 64);

    let parsed = Config::parse_yaml("limits:\n  maxBlockingStateReads: 7\n")
        .expect("parse blocking state read limit");
    assert_eq!(parsed.limits.max_blocking_state_reads, 7);
    let mut configuration = valid_config();
    configuration.limits.max_blocking_state_reads = parsed.limits.max_blocking_state_reads;
    configuration.validate().expect("positive read limit");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(components.effects.max_blocking_state_reads, 7);

    let zero = Config::parse_yaml("limits:\n  maxBlockingStateReads: 0\n")
        .expect("parse zero blocking state read limit");
    configuration.limits.max_blocking_state_reads = zero.limits.max_blocking_state_reads;
    assert!(matches!(
        configuration.validate(),
        Err(ConfigError::Invalid {
            field: "limits.maxBlockingStateReads",
            ..
        })
    ));
}

#[test]
fn history_segment_target_bytes_reaches_run_and_child_settings() {
    let parsed = Config::parse_yaml("history:\n  segmentTargetBytes: 65536\n")
        .expect("parse the history segment target");
    let mut configuration = valid_config();
    configuration.history.segment_target_bytes = parsed.history.segment_target_bytes;
    configuration
        .validate()
        .expect("a valid history segment target");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(
        components
            .flow_coordination
            .run_settings
            .history_segment_target_bytes,
        65536
    );
    assert_eq!(
        components
            .effects
            .child_run_settings
            .history_segment_target_bytes,
        65536
    );
}

#[test]
fn step_and_channel_limits_reach_run_and_child_settings() {
    let default_components =
        ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    for settings in [
        default_components.flow_coordination.run_settings,
        default_components.effects.child_run_settings,
    ] {
        assert_eq!(settings.max_active_step_executions, 1_000);
        assert_eq!(settings.max_channel_messages, 1_000);
        // New top-level and child runs record that the Step limit is enforced.
        assert!(settings.enforce_active_step_limit);
    }
    let parsed =
        Config::parse_yaml("limits:\n  maxConcurrentStepsPerFlow: 7\n  maxChannelMessages: 9\n")
            .expect("parse the Step and Channel limits");
    let mut configuration = valid_config();
    configuration.limits.max_concurrent_steps_per_flow =
        parsed.limits.max_concurrent_steps_per_flow;
    configuration.limits.max_channel_messages = parsed.limits.max_channel_messages;
    configuration
        .validate()
        .expect("valid Step and Channel limits");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    for settings in [
        components.flow_coordination.run_settings,
        components.effects.child_run_settings,
    ] {
        assert_eq!(settings.max_active_step_executions, 7);
        assert_eq!(settings.max_channel_messages, 9);
    }
}

#[test]
fn superseded_value_grace_period_reaches_run_and_child_settings() {
    let default_components =
        ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    assert_eq!(
        default_components
            .flow_coordination
            .run_settings
            .superseded_value_grace_micros,
        10 * 60 * 1_000_000
    );
    let parsed = Config::parse_yaml("history:\n  supersededValueGracePeriod: 90s\n")
        .expect("parse the superseded value grace period");
    let mut configuration = valid_config();
    configuration.history.superseded_value_grace_period =
        parsed.history.superseded_value_grace_period;
    configuration.validate().expect("a valid grace period");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(
        components
            .flow_coordination
            .run_settings
            .superseded_value_grace_micros,
        90 * 1_000_000
    );
    assert_eq!(
        components
            .effects
            .child_run_settings
            .superseded_value_grace_micros,
        90 * 1_000_000
    );
    for too_short in [Duration::ZERO, Duration::from_nanos(500)] {
        configuration.history.superseded_value_grace_period = too_short;
        assert!(
            matches!(
                configuration.validate(),
                Err(ConfigError::Invalid {
                    field: "history.supersededValueGracePeriod",
                    ..
                })
            ),
            "{too_short:?} is rejected"
        );
    }
    configuration.history.superseded_value_grace_period = Duration::from_micros(1);
    configuration
        .validate()
        .expect("one microsecond is the shortest grace period");
}

#[test]
fn removed_history_keys_are_accepted_ignored_and_logged_at_startup() {
    let yaml = "history:\n  offloadEnabled: true\n  deleteExpiredObjects: true\n  \
                maxRetainedSupersededBytes: 1048576\n";
    let parsed = Config::parse_yaml(yaml).expect("removed history keys still parse");
    let ignored_keys: Vec<_> = parsed
        .history
        .ignored_keys()
        .iter()
        .map(|key| key.ignored_key)
        .collect();
    assert_eq!(
        ignored_keys,
        [
            "history.offloadEnabled",
            "history.deleteExpiredObjects",
            "history.maxRetainedSupersededBytes",
        ]
    );
    assert!(parsed.history.deprecated_keys().is_empty());
    let log = captured_warnings(&parsed);
    for key in &ignored_keys {
        assert!(
            log.contains("configuration uses a removed key that has no effect")
                && log.contains(&format!("ignored_key=\"{key}\"")),
            "{log}"
        );
    }
    let mut configuration = valid_config();
    configuration.history = parsed.history;
    configuration
        .validate()
        .expect("removed keys never fail validation");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    for settings in [
        components.flow_coordination.run_settings,
        components.effects.child_run_settings,
    ] {
        assert_eq!(
            (
                settings.max_retained_superseded_bytes,
                settings.delete_expired_history_objects,
                settings.offload_history,
            ),
            (256 * 1024 * 1024, false, Some(true)),
            "runs record the built-in values, which runs with an offload choice ignore"
        );
    }

    let temporary = tempfile::tempdir().expect("test directory");
    let overrides_path = temporary.path().join("removed-history-keys.yaml");
    fs::write(&overrides_path, yaml).expect("write test config");
    for load in [Config::load_dev, Config::load_local] {
        let loaded = load(&single_node_options(
            temporary.path().join("data"),
            Some(overrides_path.clone()),
        ))
        .expect("single-node commands accept the removed keys");
        assert_eq!(loaded.history.ignored_keys().len(), 3);
    }
}

#[test]
fn metrics_level_parses_each_level_and_rejects_others() {
    for (yaml_name, level) in [
        ("basic", MetricsLevel::Basic),
        ("advanced", MetricsLevel::Advanced),
        ("verbose", MetricsLevel::Verbose),
    ] {
        let parsed = Config::parse_yaml(&format!("metrics:\n  level: {yaml_name}\n"))
            .expect("a known metrics level parses");
        assert_eq!(parsed.metrics.level, level);
        assert_eq!(level.yaml_name(), yaml_name);
    }
    let error = Config::parse_yaml("metrics:\n  level: bogus\n")
        .expect_err("an unknown metrics level fails startup");
    assert!(matches!(error, ConfigError::Yaml { .. }), "{error}");
    assert!(error.to_string().contains("metrics.level"), "{error}");
}

#[test]
fn history_offload_set_to_false_fails_startup_in_every_mode() {
    let yaml = "history:\n  offloadEnabled: false\n";
    let assert_offload_error = |error: ConfigError| {
        assert!(matches!(error, ConfigError::Yaml { .. }), "{error}");
        let message = error.to_string();
        assert!(
            message.contains("the server can no longer turn history offload off")
                && message.contains("remove history.offloadEnabled"),
            "{message}"
        );
    };
    assert_offload_error(
        Config::parse_yaml(yaml).expect_err("serve rejects offloadEnabled: false"),
    );
    let temporary = tempfile::tempdir().expect("test directory");
    let overrides_path = temporary.path().join("offload-disabled.yaml");
    fs::write(&overrides_path, yaml).expect("write test config");
    for load in [Config::load_dev, Config::load_local] {
        assert_offload_error(
            load(&single_node_options(
                temporary.path().join("data"),
                Some(overrides_path.clone()),
            ))
            .expect_err("single-node commands reject offloadEnabled: false"),
        );
    }
}

#[test]
fn each_mode_gets_its_default_history_window() {
    let max_window_events = HistoryConfig::default().max_window_events;
    let serve = Config::parse_yaml("cluster:\n  nodeId: node-a\n").expect("serve YAML");
    assert_eq!(serve.history.window_events, SERVE_HISTORY_WINDOW_EVENTS);
    assert_eq!(serve.history.window_events, 50_000);
    assert_eq!(Config::default().history.window_events, 50_000);
    let temporary = tempfile::tempdir().expect("test directory");
    let other_history_key_path = temporary.path().join("history-upload-concurrency.yaml");
    fs::write(
        &other_history_key_path,
        "history:\n  uploadConcurrency: 5\n",
    )
    .expect("write test config");
    let window_path = temporary.path().join("history-window.yaml");
    fs::write(&window_path, "history:\n  windowEvents: 2000\n").expect("write test config");
    let unlimited_window_path = temporary.path().join("history-unlimited-window.yaml");
    fs::write(&unlimited_window_path, "history:\n  windowEvents: 0\n").expect("write test config");
    let deprecated_window_path = temporary.path().join("history-semantic-window.yaml");
    fs::write(
        &deprecated_window_path,
        "history:\n  windowSemanticEvents: 3000\n",
    )
    .expect("write test config");
    for load in [Config::load_dev, Config::load_local] {
        let load_with = |overrides: Option<PathBuf>| {
            load(&single_node_options(
                temporary.path().join("data"),
                overrides,
            ))
            .expect("single-node configuration")
        };
        let without_overrides = load_with(None);
        assert_eq!(without_overrides.history.window_events, 5_000);
        assert_eq!(
            load_with(Some(other_history_key_path.clone()))
                .history
                .window_events,
            5_000
        );
        assert_eq!(
            load_with(Some(window_path.clone())).history.window_events,
            2_000
        );
        assert_eq!(
            load_with(Some(unlimited_window_path.clone()))
                .history
                .window_events,
            0,
            "an unlimited window is not replaced by the default"
        );
        assert_eq!(
            load_with(Some(deprecated_window_path.clone()))
                .history
                .window_events,
            3_000,
            "a window under the deprecated key is not replaced by the default"
        );
        let components =
            ComponentConfigs::from_config(&without_overrides, false).expect("component config");
        assert_eq!(
            components
                .flow_coordination
                .run_settings
                .history_window_events,
            5_000
        );
        assert_eq!(
            components.effects.child_run_settings.history_window_events,
            5_000
        );
        assert!(without_overrides.history.window_events <= max_window_events);
        assert!(
            without_overrides.history.prune_chunk_size <= without_overrides.history.window_events
        );
    }
    assert!(serve.history.window_events <= max_window_events);
    assert!(serve.history.prune_chunk_size <= serve.history.window_events);
}

#[test]
fn history_upload_limits_reach_the_effect_runner() {
    let defaults = Config::default().history;
    assert_eq!(defaults.upload_concurrency, 256);
    assert_eq!(defaults.upload_min_concurrency, 16);
    assert_eq!(defaults.upload_max_in_flight_bytes, 128 * 1024 * 1024);
    assert_eq!(
        ComponentConfigs::from_config(&valid_config(), false)
            .expect("component config")
            .effects
            .history_upload_limits,
        HistoryUploadLimits {
            max_concurrency: 256,
            min_concurrency: 16,
            max_in_flight_bytes: 128 * 1024 * 1024,
        }
    );
    // A configuration from before the adaptive limit still validates, with a smaller cap.
    let parsed = Config::parse_yaml("history:\n  uploadConcurrency: 3\n")
        .expect("parse the history upload concurrency");
    let mut configuration = valid_config();
    configuration.history.upload_concurrency = parsed.history.upload_concurrency;
    configuration
        .validate()
        .expect("a valid history upload concurrency");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(components.effects.history_upload_limits.max_concurrency, 3);
    assert_eq!(components.effects.history_upload_limits.min_concurrency, 16);

    let parsed = Config::parse_yaml(
        "history:\n  uploadMinConcurrency: 8\n  uploadMaxInFlightBytes: 33554432\n",
    )
    .expect("parse the history upload limits");
    let mut configuration = valid_config();
    configuration.history.upload_min_concurrency = parsed.history.upload_min_concurrency;
    configuration.history.upload_max_in_flight_bytes = parsed.history.upload_max_in_flight_bytes;
    configuration
        .validate()
        .expect("valid history upload limits");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(components.effects.history_upload_limits.min_concurrency, 8);
    assert_eq!(
        components.effects.history_upload_limits.max_in_flight_bytes,
        32 * 1024 * 1024
    );
}

#[test]
fn history_read_settings_reach_the_segment_reader() {
    let defaults = Config::default();
    assert_eq!(defaults.history.read_cache_max_bytes, 1 << 30);
    assert_eq!(defaults.history.object_read_concurrency, 32);
    let mut configuration = valid_config();
    let reads = ComponentConfigs::from_config(&configuration, false)
        .expect("component config")
        .history_reads;
    assert_eq!(reads.read_cache_max_bytes, 1 << 30);
    assert_eq!(reads.object_read_concurrency, 32);
    assert_eq!(
        reads.read_cache_directory,
        Some(
            configuration
                .local_storage
                .directory
                .with_file_name(format!(
                    "{}-history-read-cache",
                    configuration
                        .local_storage
                        .directory
                        .file_name()
                        .expect("the test store directory has a name")
                        .to_string_lossy()
                ))
        )
    );
    let parsed =
        Config::parse_yaml("history:\n  readCacheMaxBytes: 0\n  objectReadConcurrency: 4\n")
            .expect("parse the history read settings");
    configuration.history.read_cache_max_bytes = parsed.history.read_cache_max_bytes;
    configuration.history.object_read_concurrency = parsed.history.object_read_concurrency;
    configuration
        .validate()
        .expect("valid history read settings");
    let reads = ComponentConfigs::from_config(&configuration, false)
        .expect("component config")
        .history_reads;
    assert_eq!(reads.read_cache_max_bytes, 0);
    assert_eq!(reads.object_read_concurrency, 4);
}

#[cfg(unix)]
#[test]
fn a_read_cache_directory_inside_the_local_store_is_rejected_through_any_alias() {
    let root = tempfile::tempdir().expect("a temporary directory");
    let store = root.path().join("store");
    std::fs::create_dir_all(&store).expect("the store directory is created");
    let alias = root.path().join("alias");
    std::os::unix::fs::symlink(&store, &alias).expect("the alias links to the store");
    let is_rejected = |local_storage_directory: PathBuf, read_cache_directory: PathBuf| {
        let mut configuration = valid_config();
        configuration.local_storage.directory = local_storage_directory;
        configuration.history.read_cache_directory = Some(read_cache_directory);
        matches!(
            configuration.validate(),
            Err(ConfigError::Invalid {
                field: "history.readCacheDirectory",
                ..
            })
        )
    };
    assert!(
        is_rejected(store.clone(), alias.join("cache")),
        "a symlink alias"
    );
    assert!(
        is_rejected(store.clone(), root.path().join("other/../store/cache")),
        "parent components"
    );
    assert!(
        is_rejected(store.clone(), root.path().join("missing/../alias/cache")),
        "parent components after a missing directory, through a symlink"
    );
    assert!(
        is_rejected(store.clone(), root.path().join("elsewhere/../outside")),
        "any parent component, even one that would resolve outside the store"
    );
    assert!(
        is_rejected(alias.clone(), store.join("not-yet-created/cache")),
        "a local store named through a symlink"
    );
    let current = std::env::current_dir().expect("a current directory");
    assert!(
        is_rejected(
            PathBuf::from("relative-store-for-validation"),
            current.join("relative-store-for-validation/cache"),
        ),
        "a relative local store and an absolute cache"
    );
    assert!(
        !is_rejected(store.clone(), root.path().join("store-history-read-cache")),
        "a sibling with the store's name as a prefix is accepted"
    );
}

#[test]
fn run_limits_and_the_child_result_limit_reach_run_settings() {
    assert_eq!(
        Config::default().limits.max_child_flow_result_bytes,
        16 * 1024 * 1024
    );
    let parsed = Config::parse_yaml(
        "values:\n  maxValueBytes: 1048576\nlimits:\n  maxFlowStateBytes: 4194304\n  maxChildFlowResultBytes: 2048\n",
    )
    .expect("parse run limits");
    let mut configuration = valid_config();
    configuration.values.max_value_bytes = parsed.values.max_value_bytes;
    configuration.limits.max_flow_state_bytes = parsed.limits.max_flow_state_bytes;
    configuration.limits.max_child_flow_result_bytes = parsed.limits.max_child_flow_result_bytes;
    configuration.validate().expect("valid run limits");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    let run_settings = components.flow_coordination.run_settings;
    assert_eq!(run_settings.max_run_state_bytes, 4 * 1024 * 1024);
    assert_eq!(run_settings.max_value_bytes, 1024 * 1024);
    assert_eq!(run_settings.max_child_flow_result_bytes, 2048);
    let child_run_settings = components.effects.child_run_settings;
    assert_eq!(child_run_settings.max_child_flow_result_bytes, 2048);
    assert_eq!(child_run_settings.history_segment_target_bytes, 4 << 20);
    assert_eq!(run_settings.history_segment_target_bytes, 4 << 20);
    assert_eq!(
        child_run_settings.max_run_state_bytes,
        EffectsConfig::default()
            .child_run_settings
            .max_run_state_bytes
    );
}

#[test]
fn checkpoint_thresholds_default_and_reach_run_settings() {
    let defaults = ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    let default_run_settings = defaults.flow_coordination.run_settings;
    assert_eq!(default_run_settings.checkpoint_command_threshold, 1_000);
    assert_eq!(
        default_run_settings.checkpoint_row_write_bytes_threshold,
        1024 * 1024
    );
    assert_eq!(
        defaults
            .effects
            .child_run_settings
            .checkpoint_command_threshold,
        1_000
    );
    let parsed = Config::parse_yaml(
        "history:\n  checkpointRowWriteBytesThreshold: 4096\n  checkpointCommandThreshold: 250\n",
    )
    .expect("parse checkpoint thresholds");
    assert!(parsed.history.deprecated_keys().is_empty());
    let mut configuration = valid_config();
    configuration.history = parsed.history;
    configuration
        .validate()
        .expect("valid checkpoint thresholds");
    let run_settings = ComponentConfigs::from_config(&configuration, false)
        .expect("component config")
        .flow_coordination
        .run_settings;
    assert_eq!(run_settings.checkpoint_row_write_bytes_threshold, 4096);
    assert_eq!(run_settings.checkpoint_command_threshold, 250);
}

#[test]
fn deprecated_checkpoint_keys_apply_and_log_a_startup_warning() {
    let parsed = Config::parse_yaml(
        "history:\n  checkpointMinWrittenBytes: 4096\n  checkpointCommandInterval: 250\n",
    )
    .expect("deprecated checkpoint keys still parse");
    assert_eq!(parsed.history.checkpoint_row_write_bytes_threshold, 4096);
    assert_eq!(parsed.history.checkpoint_command_threshold, 250);
    let deprecated_keys: Vec<_> = parsed
        .history
        .deprecated_keys()
        .iter()
        .map(|key| (key.deprecated_key, key.replacement_key))
        .collect();
    assert_eq!(
        deprecated_keys,
        [
            (
                "history.checkpointMinWrittenBytes",
                "history.checkpointRowWriteBytesThreshold"
            ),
            (
                "history.checkpointCommandInterval",
                "history.checkpointCommandThreshold"
            ),
        ]
    );
    let log = captured_warnings(&parsed);
    assert!(
        log.contains("configuration uses a deprecated key")
            && log.contains("deprecated_key=\"history.checkpointMinWrittenBytes\"")
            && log.contains("replacement_key=\"history.checkpointCommandThreshold\""),
        "{log}"
    );
    assert!(captured_warnings(&Config::default()).is_empty());
}

#[test]
fn a_checkpoint_key_set_under_both_names_is_rejected() {
    for (yaml, deprecated_key) in [
        (
            "history:\n  checkpointMinWrittenBytes: 4096\n  checkpointRowWriteBytesThreshold: 4096\n",
            "history.checkpointMinWrittenBytes",
        ),
        (
            "history:\n  checkpointCommandThreshold: 250\n  checkpointCommandInterval: 250\n",
            "history.checkpointCommandInterval",
        ),
        (
            "history:\n  checkpointCommandThreshold: 250\n  checkpointCommandInterval: null\n",
            "history.checkpointCommandInterval",
        ),
        (
            "history:\n  checkpointCommandThreshold: null\n  checkpointCommandInterval: 250\n",
            "history.checkpointCommandInterval",
        ),
        (
            "history:\n  checkpointRowWriteBytesThreshold: 4096\n  checkpointMinWrittenBytes: null\n",
            "history.checkpointMinWrittenBytes",
        ),
        (
            "history:\n  checkpointRowWriteBytesThreshold: null\n  checkpointMinWrittenBytes: 4096\n",
            "history.checkpointMinWrittenBytes",
        ),
    ] {
        let error = Config::parse_yaml(yaml).expect_err("both names of one key must fail");
        assert!(matches!(error, ConfigError::Yaml { .. }), "{error}");
        assert!(
            error.to_string().contains(deprecated_key) && error.to_string().contains("both set"),
            "{error}"
        );
    }
}

#[test]
fn a_null_checkpoint_key_is_rejected_by_name() {
    for key in [
        "checkpointRowWriteBytesThreshold",
        "checkpointMinWrittenBytes",
        "checkpointCommandThreshold",
        "checkpointCommandInterval",
    ] {
        let error = Config::parse_yaml(&format!("history:\n  {key}: null\n"))
            .expect_err("a null checkpoint key must fail");
        assert!(matches!(error, ConfigError::Yaml { .. }), "{error}");
        assert!(
            error
                .to_string()
                .contains(&format!("history.{key} is null")),
            "{error}"
        );
    }
}

#[test]
fn time_travel_replay_memory_reaches_the_flow_runtime_and_must_be_positive() {
    assert_eq!(
        Config::default().history.time_travel_replay_memory_bytes,
        1024 * 1024 * 1024
    );
    assert_eq!(
        ComponentConfigs::from_config(&valid_config(), false)
            .expect("component config")
            .flow_coordination
            .time_travel_replay_memory_bytes,
        1024 * 1024 * 1024
    );
    let parsed = Config::parse_yaml("history:\n  timeTravelReplayMemoryBytes: 4096\n")
        .expect("parse the time travel replay memory");
    let mut configuration = valid_config();
    configuration.history.time_travel_replay_memory_bytes =
        parsed.history.time_travel_replay_memory_bytes;
    configuration
        .validate()
        .expect("a positive replay memory is valid");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(
        components.flow_coordination.time_travel_replay_memory_bytes,
        4096
    );
    configuration.history.time_travel_replay_memory_bytes = 0;
    let error = configuration
        .validate()
        .expect_err("a zero replay memory is invalid");
    assert!(
        error
            .to_string()
            .contains("history.timeTravelReplayMemoryBytes"),
        "{error}"
    );
}

#[test]
fn history_window_settings_default_and_reach_run_settings_and_validation() {
    let defaults = ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    let default_run_settings = defaults.flow_coordination.run_settings;
    assert_eq!(default_run_settings.history_window_events, 50_000);
    assert_eq!(default_run_settings.history_prune_chunk_events, 1_000);
    assert_eq!(
        defaults.validation().max_history_window_events,
        1_000_000_000
    );
    assert_eq!(
        defaults.effects.child_run_settings.history_window_events,
        50_000
    );
    let parsed = Config::parse_yaml(
        "history:\n  windowEvents: 2000\n  pruneChunkSize: 50\n  maxWindowEvents: 5000\n",
    )
    .expect("parse history window settings");
    assert!(parsed.history.deprecated_keys().is_empty());
    let mut configuration = valid_config();
    configuration.history = parsed.history;
    configuration.validate().expect("valid history window");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    let run_settings = components.flow_coordination.run_settings;
    assert_eq!(run_settings.history_window_events, 2000);
    assert_eq!(run_settings.history_prune_chunk_events, 50);
    assert_eq!(components.validation().max_history_window_events, 5000);
    let child_run_settings = components.effects.child_run_settings;
    assert_eq!(child_run_settings.history_window_events, 2000);
    assert_eq!(child_run_settings.history_prune_chunk_events, 50);
    // The per-run maximum does not limit the server window.
    let mut configuration = valid_config();
    configuration.history.window_events = 200_000;
    configuration.history.max_window_events = 1000;
    configuration
        .validate()
        .expect("a server window above the per-run maximum stays valid");
}

#[test]
fn zero_history_windows_mean_unlimited_and_reach_run_settings_and_validation() {
    let parsed = Config::parse_yaml(
        "history:\n  windowEvents: 0\n  pruneChunkSize: 5000\n  maxWindowEvents: 0\n",
    )
    .expect("parse unlimited history window settings");
    let mut configuration = valid_config();
    configuration.history = parsed.history;
    configuration
        .validate()
        .expect("an unlimited server window allows any positive prune chunk");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    let run_settings = components.flow_coordination.run_settings;
    assert_eq!(run_settings.history_window_events, 0);
    assert_eq!(run_settings.history_prune_chunk_events, 5000);
    assert_eq!(components.validation().max_history_window_events, 0);
    assert_eq!(
        components.effects.child_run_settings.history_window_events,
        0
    );
    let error = Config::parse_yaml("history:\n  windowEvents: -1\n")
        .expect_err("a negative window does not parse");
    assert!(error.to_string().contains("windowEvents"), "{error}");
}

#[test]
fn the_effective_configuration_log_reports_the_resolved_history_window_settings() {
    let mut configuration = valid_config();
    configuration.history.window_events = 0;
    configuration.history.max_window_events = 0;
    configuration.history.prune_chunk_size = 700;
    for has_embedded_object_store in [false, true] {
        let log = captured_log(|| configuration.log_effective_config(has_embedded_object_store));
        assert!(log.contains("effective configuration"), "{log}");
        assert!(log.contains("history_window_events=0"), "{log}");
        assert!(log.contains("history_max_window_events=0"), "{log}");
        assert!(log.contains("history_prune_chunk_size=700"), "{log}");
    }
    let log = captured_log(|| valid_config().log_effective_config(false));
    assert!(log.contains("history_window_events=50000"), "{log}");
    assert!(
        log.contains("history_max_window_events=1000000000"),
        "{log}"
    );
}

#[test]
fn the_deprecated_window_key_applies_and_logs_a_startup_warning() {
    let parsed = Config::parse_yaml("history:\n  windowSemanticEvents: 2000\n")
        .expect("the deprecated window key still parses");
    assert_eq!(parsed.history.window_events, 2000);
    let deprecated_keys: Vec<_> = parsed
        .history
        .deprecated_keys()
        .iter()
        .map(|key| (key.deprecated_key, key.replacement_key))
        .collect();
    assert_eq!(
        deprecated_keys,
        [("history.windowSemanticEvents", "history.windowEvents")]
    );
    let log = captured_warnings(&parsed);
    assert!(
        log.contains("configuration uses a deprecated key")
            && log.contains("deprecated_key=\"history.windowSemanticEvents\"")
            && log.contains("replacement_key=\"history.windowEvents\""),
        "{log}"
    );
}

#[test]
fn the_window_key_set_under_both_names_or_null_is_rejected() {
    for yaml in [
        "history:\n  windowEvents: 2000\n  windowSemanticEvents: 2000\n",
        "history:\n  windowEvents: 2000\n  windowSemanticEvents: null\n",
        "history:\n  windowEvents: null\n  windowSemanticEvents: 2000\n",
    ] {
        let error = Config::parse_yaml(yaml).expect_err("both names of one key must fail");
        assert!(matches!(error, ConfigError::Yaml { .. }), "{error}");
        assert!(
            error.to_string().contains("history.windowSemanticEvents")
                && error.to_string().contains("both set"),
            "{error}"
        );
    }
    for key in ["windowEvents", "windowSemanticEvents"] {
        let error = Config::parse_yaml(&format!("history:\n  {key}: null\n"))
            .expect_err("a null window key must fail");
        assert!(matches!(error, ConfigError::Yaml { .. }), "{error}");
        assert!(
            error
                .to_string()
                .contains(&format!("history.{key} is null")),
            "{error}"
        );
    }
}

/// Returns what the deprecated-key startup check logs for `configuration`.
fn captured_warnings(configuration: &Config) -> String {
    captured_log(|| configuration.warn_about_deprecated_keys())
}

/// Returns what `log_lines` logs.
fn captured_log(log_lines: impl FnOnce()) -> String {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let writer_buffer = buffer.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || CapturedLog(writer_buffer.clone()))
        .finish();
    tracing::subscriber::with_default(subscriber, log_lines);
    let bytes = buffer
        .lock()
        .expect("the log buffer lock is not poisoned")
        .clone();
    String::from_utf8(bytes).expect("logs are UTF-8")
}

struct CapturedLog(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .expect("the log buffer lock is not poisoned")
            .extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[test]
fn replay_and_local_store_disk_settings_reach_the_engine_node() {
    let defaults = ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    assert_eq!(
        defaults
            .engine_node
            .recovery
            .log_read_ahead
            .max_read_ahead_batches,
        64
    );
    assert_eq!(
        defaults
            .engine_node
            .recovery
            .log_read_ahead
            .max_buffered_bytes,
        64 * 1024 * 1024
    );
    assert_eq!(
        defaults.engine_node.recovery.compact_after_replay_bytes,
        16 * 1024 * 1024
    );
    assert_eq!(
        defaults.engine_node.recovery.retained_set_aside_store_count,
        1
    );

    let parsed = Config::parse_yaml(
        "localStorage:\n  maxWalBytes: 134217728\n  compactAfterReplayBytes: 0\n  retainedSetAsideStoreCount: 0\nrecovery:\n  readAheadBatches: 8\n  readAheadBytes: 1048576\n",
    )
    .expect("parse replay settings");
    let mut configuration = valid_config();
    configuration.local_storage.max_wal_bytes = parsed.local_storage.max_wal_bytes;
    configuration.local_storage.compact_after_replay_bytes =
        parsed.local_storage.compact_after_replay_bytes;
    configuration.local_storage.retained_set_aside_store_count =
        parsed.local_storage.retained_set_aside_store_count;
    configuration.recovery = parsed.recovery;
    configuration.validate().expect("valid replay settings");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    let recovery = components.engine_node.recovery;
    assert_eq!(recovery.startup_read_retry_budget, Duration::from_secs(30));
    assert_eq!(recovery.log_read_ahead.max_read_ahead_batches, 8);
    assert_eq!(recovery.log_read_ahead.max_buffered_bytes, 1024 * 1024);
    assert_eq!(recovery.compact_after_replay_bytes, 0);
    assert_eq!(recovery.retained_set_aside_store_count, 0);
    let LocalStoreConfig::RocksDb { options, .. } = components.engine_node.local_store else {
        panic!("serve uses a RocksDB local store");
    };
    assert_eq!(options.max_total_wal_bytes, 128 * 1024 * 1024);
}

#[test]
fn replay_check_yaml_override_reaches_the_engine_node() {
    let mut configuration = valid_config();
    assert_eq!(configuration.commit.debug_replay_checks, None);
    let parsed = Config::parse_yaml("commit:\n  debugReplayChecks: false\n")
        .expect("parse replay check override");
    configuration.commit = parsed.commit;
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert!(!components.engine_node.commit.debug_replay_checks);
}

#[test]
fn batch_write_deadline_defaults_to_ten_seconds_and_reaches_the_engine_node() {
    let defaults = ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    assert_eq!(
        valid_config().commit.batch_write_deadline,
        Duration::from_secs(10)
    );
    assert_eq!(
        defaults.engine_node.commit.batch_write_deadline,
        dexzd_engine::CommitConfig::default().batch_write_deadline
    );

    let parsed = Config::parse_yaml("commit:\n  batchWriteDeadline: 45s\n")
        .expect("parse batch write deadline");
    let mut configuration = valid_config();
    configuration.commit = parsed.commit;
    configuration.validate().expect("a 45 s deadline is valid");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert_eq!(
        components.engine_node.commit.batch_write_deadline,
        Duration::from_secs(45)
    );

    configuration.commit.batch_write_deadline = Duration::from_secs(300);
    configuration
        .validate()
        .expect("the 5 minute bound is valid");
    for deadline in [Duration::ZERO, Duration::from_millis(300_001)] {
        configuration.commit.batch_write_deadline = deadline;
        let error = configuration
            .validate()
            .expect_err("invalid batch write deadline");
        assert!(
            matches!(
                &error,
                ConfigError::Invalid {
                    field: "commit.batchWriteDeadline",
                    message,
                } if message == "must be positive and at most 5 minutes"
            ),
            "{deadline:?}: {error}"
        );
    }

    for yaml in [
        "commit:\n  batchWriteDeadlines: 45s\n",
        "commit:\n  batchWriteDeadline: 45\n",
    ] {
        assert!(
            matches!(Config::parse_yaml(yaml), Err(ConfigError::Yaml { .. })),
            "{yaml}"
        );
    }
}

#[test]
fn dev_flags_override_yaml_and_create_documented_local_layout() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("config.yaml");
    fs::write(&yaml_path, "cluster:\n  nodeId: other\nobjectStore:\n  endpoint: 'https://external.invalid'\n  region: other-region\napi:\n  listen: '0.0.0.0:9000'\nsearch:\n  backend: paradedb\n  paradeDbConnectionString: postgres://localhost/dex\nstreamStore:\n  backend: disabled\ndev:\n  durabilityMode: relaxed\n").expect("write test config");
    let data_directory = temporary.path().join("data");
    let log_directory = temporary.path().join("logs");
    let options = DevCommandOptions {
        data_dir: data_directory.clone(),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: Some(log_directory.clone()),
        config: Some(yaml_path),
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    };
    let configuration = Config::load_dev(&options).expect("dev configuration");
    let flag_override = Config::load_dev(&DevCommandOptions {
        data_dir: options.data_dir.clone(),
        listen: options.listen,
        log_dir: None,
        config: options.config.clone(),
        attribute_store_config: None,
        durability: Some(DevDurabilityMode::ProcessCrashSafe),
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect("dev configuration with a durability flag");
    assert_eq!(
        flag_override.dev.durability_mode,
        DevDurabilityMode::ProcessCrashSafe,
        "--durability overrides dev.durabilityMode from --config"
    );
    assert_eq!(configuration.cluster.node_id, "dev");
    assert_eq!(Some(configuration.api.listen), options.listen);
    assert_eq!(configuration.dev.data_directory, data_directory);
    assert_eq!(
        configuration.dev.s3_data_directory,
        options.data_dir.join("s3")
    );
    assert_eq!(
        configuration.local_storage.directory,
        options.data_dir.join("store")
    );
    assert_eq!(configuration.dev.log_directory, Some(log_directory));
    assert_eq!(
        configuration.dev.durability_mode,
        DevDurabilityMode::Relaxed
    );
    assert_eq!(configuration.object_store.bucket, "dex-dev");
    assert_eq!(configuration.object_store.endpoint, "http://127.0.0.1:0");
    assert_eq!(configuration.object_store.region, "us-east-1");
    assert!(configuration.object_store.force_path_style);
    assert_eq!(
        configuration.object_store.credentials_source,
        CredentialSource::Anonymous
    );
    assert_eq!(configuration.search.backend, SearchBackend::Paradedb);
    assert_eq!(
        configuration.stream_store.backend,
        StreamStoreBackend::Disabled
    );
    let defaults = Config::load_dev(&DevCommandOptions {
        data_dir: temporary.path().join("other-data"),
        listen: options.listen,
        log_dir: None,
        config: None,
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect("dev defaults without YAML");
    assert_eq!(
        defaults.dev.s3_data_directory,
        temporary.path().join("other-data/s3")
    );
    assert_eq!(
        defaults.local_storage.directory,
        temporary.path().join("other-data/store")
    );
    assert_eq!(defaults.dev.durability_mode, DevDurabilityMode::Strict);
    assert_eq!(defaults.search.backend, SearchBackend::Builtin);
    assert_eq!(defaults.stream_store.backend, StreamStoreBackend::Memory);
    assert_eq!(defaults.object_store.endpoint, "http://127.0.0.1:0");
    let empty_data_directory = Config::load_dev(&DevCommandOptions {
        data_dir: PathBuf::new(),
        listen: options.listen,
        log_dir: None,
        config: None,
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("empty dev data directory");
    assert!(matches!(
        empty_data_directory,
        ConfigError::Invalid {
            field: "dev.dataDirectory",
            ..
        }
    ));
}

#[test]
fn dev_defaults_to_a_ninety_second_lease_and_twenty_second_renewal_attempts_unless_overridden() {
    let temporary = tempfile::tempdir().expect("test directory");
    let dev_options = |config: Option<PathBuf>| DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config,
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    };
    // load_dev validates the result, so the dev lease settings pass the server's checks.
    let without_overrides =
        Config::load_dev(&dev_options(None)).expect("dev defaults without YAML");
    assert_eq!(without_overrides.lease.duration, Duration::from_secs(90));
    assert_eq!(
        without_overrides.lease.renewal_attempt_timeout,
        Some(Duration::from_secs(20))
    );
    let engine_lease = ComponentConfigs::from_config(&without_overrides, true)
        .expect("dev component configuration")
        .engine_node
        .lease;
    assert_eq!(engine_lease.duration, Duration::from_secs(90));
    assert_eq!(
        engine_lease.effective_renewal_attempt_timeout(),
        Duration::from_secs(20)
    );

    let other_lease_key_path = temporary.path().join("fail-if-held.yaml");
    fs::write(&other_lease_key_path, "lease:\n  failIfHeld: true\n").expect("write test config");
    let with_other_lease_key = Config::load_dev(&dev_options(Some(other_lease_key_path)))
        .expect("dev configuration with another lease key");
    assert_eq!(with_other_lease_key.lease.duration, Duration::from_secs(90));
    assert_eq!(
        with_other_lease_key.lease.renewal_attempt_timeout,
        Some(Duration::from_secs(20))
    );
    assert!(with_other_lease_key.lease.fail_if_held);

    let explicit_duration_path = temporary.path().join("lease-duration.yaml");
    fs::write(&explicit_duration_path, "lease:\n  duration: 10s\n").expect("write test config");
    let with_explicit_duration = Config::load_dev(&dev_options(Some(explicit_duration_path)))
        .expect("dev configuration with an explicit lease duration");
    assert_eq!(
        with_explicit_duration.lease.duration,
        Duration::from_secs(10)
    );
    assert_eq!(with_explicit_duration.lease.renewal_attempt_timeout, None);

    let explicit_timeout_path = temporary.path().join("renewal-attempt-timeout.yaml");
    fs::write(
        &explicit_timeout_path,
        "lease:\n  renewalAttemptTimeout: 10s\n",
    )
    .expect("write test config");
    let with_explicit_timeout = Config::load_dev(&dev_options(Some(explicit_timeout_path)))
        .expect("dev configuration with an explicit renewal attempt timeout");
    assert_eq!(
        with_explicit_timeout.lease.duration,
        Duration::from_secs(90)
    );
    assert_eq!(
        with_explicit_timeout.lease.renewal_attempt_timeout,
        Some(Duration::from_secs(10))
    );

    let serve = Config::parse_yaml("cluster:\n  nodeId: node-a\n").expect("serve YAML");
    assert_eq!(serve.lease.duration, Duration::from_secs(10));
    assert_eq!(serve.lease.renewal_attempt_timeout, None);
}

#[test]
fn renewal_attempt_timeout_must_be_positive_and_at_most_a_third_of_the_lease() {
    let with_lease = |duration_seconds: u64, timeout: Duration| {
        let mut configuration = valid_config();
        configuration.lease.duration = Duration::from_secs(duration_seconds);
        configuration.lease.renewal_attempt_timeout = Some(timeout);
        configuration
    };
    with_lease(30, Duration::from_secs(10))
        .validate()
        .expect("a timeout of one third of the lease is valid");
    let parsed = Config::parse_yaml("lease:\n  renewalAttemptTimeout: 1500ms\n")
        .expect("the lease section parses");
    assert_eq!(
        parsed.lease.renewal_attempt_timeout,
        Some(Duration::from_millis(1500))
    );
    for (duration_seconds, timeout) in [
        (30, Duration::ZERO),
        (30, Duration::from_secs(11)),
        (10, Duration::from_secs(5)),
    ] {
        let error = with_lease(duration_seconds, timeout)
            .validate()
            .expect_err("invalid renewal attempt timeout");
        assert!(
            matches!(
                error,
                ConfigError::Invalid {
                    field: "lease.renewalAttemptTimeout",
                    ..
                }
            ),
            "{duration_seconds}s lease, {timeout:?} timeout: {error}"
        );
    }
}

#[test]
fn dev_defaults_to_a_two_second_attempt_drain_unless_the_overrides_set_it() {
    let temporary = tempfile::tempdir().expect("test directory");
    let dev_options = |config: Option<PathBuf>| DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config,
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    };
    let without_overrides =
        Config::load_dev(&dev_options(None)).expect("dev defaults without YAML");
    assert_eq!(
        without_overrides.lifecycle.attempt_drain_timeout,
        Duration::from_secs(2)
    );

    let explicit_timeout_path = temporary.path().join("attempt-drain.yaml");
    fs::write(
        &explicit_timeout_path,
        "lifecycle:\n  attemptDrainTimeout: 20s\n",
    )
    .expect("write test config");
    let with_explicit_timeout = Config::load_dev(&dev_options(Some(explicit_timeout_path)))
        .expect("dev configuration with an explicit attempt drain timeout");
    assert_eq!(
        with_explicit_timeout.lifecycle.attempt_drain_timeout,
        Duration::from_secs(20)
    );

    let serve = Config::parse_yaml("cluster:\n  nodeId: node-a\n").expect("serve YAML");
    assert_eq!(
        serve.lifecycle.attempt_drain_timeout,
        Duration::from_secs(30)
    );
}

#[test]
fn application_s3_flags_serve_a_loopback_bucket_in_its_own_data_directory() {
    let temporary = tempfile::tempdir().expect("test directory");
    let data_directory = temporary.path().join("data");
    let without_flags = Config::load_dev(&single_node_options(data_directory.clone(), None))
        .expect("dev configuration without an application bucket");
    assert_eq!(without_flags.dev.application_s3, None);

    let listen = SocketAddr::from((Ipv4Addr::LOCALHOST, 8803));
    let with_flags = Config::load_dev(&DevCommandOptions {
        application_s3_listen: Some(listen),
        application_s3_bucket: Some("dex-dev-media".to_owned()),
        ..single_node_options(data_directory.clone(), None)
    })
    .expect("dev configuration with an application bucket");
    let application = with_flags
        .dev
        .application_s3
        .expect("the flags configure the application bucket");
    assert_eq!(application.listen, listen);
    assert_eq!(application.bucket, "dex-dev-media");
    assert_eq!(
        application.data_directory,
        data_directory.join("application-s3")
    );
    assert_ne!(application.data_directory, with_flags.dev.s3_data_directory);

    let non_loopback = Config::load_dev(&DevCommandOptions {
        application_s3_listen: Some(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 8803))),
        application_s3_bucket: Some("dex-dev-media".to_owned()),
        ..single_node_options(data_directory.clone(), None)
    })
    .expect_err("a non-loopback application bucket address");
    assert!(
        non_loopback.to_string().contains("not a loopback address"),
        "{non_loopback}"
    );

    let bucket_without_listen = Config::load_dev(&DevCommandOptions {
        application_s3_bucket: Some("dex-dev-media".to_owned()),
        ..single_node_options(data_directory, None)
    })
    .expect_err("an application bucket without an address");
    assert!(
        bucket_without_listen.to_string().contains("set together"),
        "{bucket_without_listen}"
    );
}

fn single_node_options(data_dir: PathBuf, config: Option<PathBuf>) -> DevCommandOptions {
    DevCommandOptions {
        data_dir,
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config,
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    }
}

#[test]
fn local_differs_from_dev_only_in_the_serve_attempt_drain_and_the_lease_defaults() {
    let temporary = tempfile::tempdir().expect("test directory");
    let options = single_node_options(temporary.path().join("data"), None);
    let local = Config::load_local(&options).expect("local defaults without YAML");
    let dev = Config::load_dev(&options).expect("dev defaults without YAML");
    assert_eq!(
        local.lifecycle.attempt_drain_timeout,
        Duration::from_secs(30)
    );
    assert_eq!(local.lifecycle, LifecycleConfig::default());
    assert_eq!(dev.lifecycle.attempt_drain_timeout, Duration::from_secs(2));
    assert_eq!(local.lease.duration, Duration::from_secs(30));
    assert_eq!(local.lease.renewal_attempt_timeout, None);
    assert!(!local.lease.fail_if_held);
    assert_eq!(dev.lease.duration, Duration::from_secs(90));
    assert_eq!(local.dev.durability_mode, DevDurabilityMode::Strict);
    assert_eq!(local.stream_store.backend, StreamStoreBackend::Memory);
    assert_eq!(local.standby.mode, StandbyMode::Cold);
    assert_eq!(local.cluster.node_id, "dev");
    assert_eq!(Some(local.api.listen), options.listen);
    assert_eq!(local.object_store.bucket, "dex-dev");
    assert_eq!(local.dev.data_directory, options.data_dir);
    assert_eq!(local.dev.s3_data_directory, options.data_dir.join("s3"));
    assert_eq!(
        local.local_storage.directory,
        options.data_dir.join("store")
    );
    assert!(local.auth.authenticators.is_empty());
    assert!(local.metrics.listen.is_empty());
    assert_eq!(local.metrics.level, MetricsLevel::Advanced);
    let dev_with_serve_drain = Config {
        lifecycle: local.lifecycle.clone(),
        lease: local.lease.clone(),
        ..dev
    };
    assert_eq!(
        local, dev_with_serve_drain,
        "local shares every other dev default, so either command serves the same data directory"
    );
}

#[test]
fn single_node_partition_count_defaults_to_32_unless_the_overrides_set_it() {
    let temporary = tempfile::tempdir().expect("test directory");
    let other_cluster_key_path = temporary.path().join("cluster-node.yaml");
    fs::write(&other_cluster_key_path, "cluster:\n  nodeId: other\n").expect("write test config");
    let explicit_count_path = temporary.path().join("partition-count.yaml");
    fs::write(&explicit_count_path, "cluster:\n  partitionCount: 1024\n")
        .expect("write test config");
    for load in [Config::load_dev, Config::load_local] {
        let without_overrides = load(&single_node_options(temporary.path().join("data"), None))
            .expect("configuration without YAML");
        assert_eq!(without_overrides.cluster.partition_count, 32);
        let with_other_cluster_key = load(&single_node_options(
            temporary.path().join("data"),
            Some(other_cluster_key_path.clone()),
        ))
        .expect("configuration with another cluster key");
        assert_eq!(with_other_cluster_key.cluster.partition_count, 32);
        let with_explicit_count = load(&single_node_options(
            temporary.path().join("data"),
            Some(explicit_count_path.clone()),
        ))
        .expect("configuration with an explicit partition count");
        assert_eq!(with_explicit_count.cluster.partition_count, 1024);
    }

    let serve = Config::parse_yaml("cluster:\n  nodeId: node-a\n").expect("serve YAML");
    assert_eq!(serve.cluster.partition_count, 1024);
}

#[test]
fn single_node_log_deletion_delay_defaults_to_one_hour_unless_the_overrides_set_it() {
    let temporary = tempfile::tempdir().expect("test directory");
    let other_snapshot_key_path = temporary.path().join("snapshot-interval.yaml");
    fs::write(&other_snapshot_key_path, "snapshot:\n  interval: 5m\n").expect("write test config");
    let explicit_delay_path = temporary.path().join("log-deletion-delay.yaml");
    fs::write(&explicit_delay_path, "snapshot:\n  logDeletionDelay: 24h\n")
        .expect("write test config");
    for load in [Config::load_dev, Config::load_local] {
        let without_overrides = load(&single_node_options(temporary.path().join("data"), None))
            .expect("configuration without YAML");
        assert_eq!(
            without_overrides.snapshot.log_deletion_delay,
            Duration::from_secs(60 * 60)
        );
        let with_other_snapshot_key = load(&single_node_options(
            temporary.path().join("data"),
            Some(other_snapshot_key_path.clone()),
        ))
        .expect("configuration with another snapshot key");
        assert_eq!(
            with_other_snapshot_key.snapshot.log_deletion_delay,
            Duration::from_secs(60 * 60)
        );
        assert_eq!(
            with_other_snapshot_key.snapshot.interval,
            Duration::from_secs(5 * 60)
        );
        let with_explicit_delay = load(&single_node_options(
            temporary.path().join("data"),
            Some(explicit_delay_path.clone()),
        ))
        .expect("configuration with an explicit log deletion delay");
        assert_eq!(
            with_explicit_delay.snapshot.log_deletion_delay,
            Duration::from_secs(24 * 60 * 60)
        );
    }

    let serve = Config::parse_yaml("cluster:\n  nodeId: node-a\n").expect("serve YAML");
    assert_eq!(
        serve.snapshot.log_deletion_delay,
        Duration::from_secs(24 * 60 * 60)
    );
}

#[test]
fn single_node_applier_lanes_above_the_default_partition_count_need_an_explicit_count() {
    let temporary = tempfile::tempdir().expect("test directory");
    let lanes_path = temporary.path().join("lanes.yaml");
    fs::write(&lanes_path, "commit:\n  applierLanes: 64\n").expect("write test config");
    let lanes_and_count_path = temporary.path().join("lanes-and-count.yaml");
    fs::write(
        &lanes_and_count_path,
        "cluster:\n  partitionCount: 1024\ncommit:\n  applierLanes: 64\n",
    )
    .expect("write test config");
    let at_default_path = temporary.path().join("lanes-at-default.yaml");
    fs::write(&at_default_path, "commit:\n  applierLanes: 32\n").expect("write test config");
    for (load, command, override_file) in [
        (
            Config::load_dev as fn(&DevCommandOptions) -> Result<Config, ConfigError>,
            "dev",
            "the --config file (with dexcli dev, the --zd-config file)",
        ),
        (Config::load_local, "local", "the --config file"),
    ] {
        let error = load(&single_node_options(
            temporary.path().join("data"),
            Some(lanes_path.clone()),
        ))
        .expect_err("64 lanes exceed the 32 default partitions");
        assert!(
            matches!(
                error,
                ConfigError::SingleNodeApplierLanesExceedDefaultPartitionCount {
                    command: actual_command,
                    override_file: actual_override_file,
                    applier_lanes: 64,
                    default_partition_count: 32,
                } if actual_command == command && actual_override_file == override_file
            ),
            "{error:?}"
        );
        let message = error.to_string();
        assert!(
            message.contains("since server-zd v0.1.20")
                && message.contains("set cluster.partitionCount")
                && message.contains("1024 for a data directory")
                && message.contains("lower commit.applierLanes to at most 32"),
            "{message}"
        );
        let with_count = load(&single_node_options(
            temporary.path().join("data"),
            Some(lanes_and_count_path.clone()),
        ))
        .expect("an explicit partition count admits 64 lanes");
        assert_eq!(with_count.commit.applier_lanes, Some(64));
        let at_default = load(&single_node_options(
            temporary.path().join("data"),
            Some(at_default_path.clone()),
        ))
        .expect("32 lanes fit the default partition count");
        assert_eq!(at_default.commit.applier_lanes, Some(32));
    }
}

#[test]
fn single_node_listen_prefers_the_flag_then_api_listen_then_loopback() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("listen.yaml");
    fs::write(&yaml_path, "api:\n  listen: '0.0.0.0:9000'\n").expect("write test config");
    let without_api_path = temporary.path().join("without-api.yaml");
    fs::write(&without_api_path, "cluster:\n  nodeId: x\n").expect("write test config");
    let flag_listen = SocketAddr::from((Ipv4Addr::LOCALHOST, 9901));
    for load in [Config::load_dev, Config::load_local] {
        let without_either = load(&DevCommandOptions {
            listen: None,
            ..single_node_options(temporary.path().join("data"), None)
        })
        .expect("configuration without a listen address");
        assert_eq!(
            without_either.api.listen,
            SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))
        );
        let yaml_without_api = load(&DevCommandOptions {
            listen: None,
            ..single_node_options(
                temporary.path().join("data"),
                Some(without_api_path.clone()),
            )
        })
        .expect("configuration with YAML but no api section");
        assert_eq!(
            yaml_without_api.api.listen,
            SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))
        );
        let from_yaml = load(&DevCommandOptions {
            listen: None,
            ..single_node_options(temporary.path().join("data"), Some(yaml_path.clone()))
        })
        .expect("configuration with api.listen");
        assert_eq!(
            from_yaml.api.listen,
            SocketAddr::from((Ipv4Addr::UNSPECIFIED, 9000))
        );
        let from_flag = load(&DevCommandOptions {
            listen: Some(flag_listen),
            ..single_node_options(temporary.path().join("data"), Some(yaml_path.clone()))
        })
        .expect("configuration with --listen and api.listen");
        assert_eq!(from_flag.api.listen, flag_listen);
    }
}

#[test]
fn local_applies_the_overrides_and_flags_that_dev_applies() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("local.yaml");
    fs::write(
        &yaml_path,
        "lifecycle:\n  attemptDrainTimeout: 5s\nlease:\n  duration: 12s\ndev:\n  durabilityMode: processCrashSafe\nstreamStore:\n  backend: disabled\nobjectStore:\n  bucket: dex-local\n",
    )
    .expect("write test config");
    let options = DevCommandOptions {
        log_dir: Some(temporary.path().join("logs")),
        ..single_node_options(temporary.path().join("data"), Some(yaml_path))
    };
    let local = Config::load_local(&options).expect("local configuration with overrides");
    let dev = Config::load_dev(&options).expect("dev configuration with overrides");
    assert_eq!(local, dev, "explicit overrides leave no profile default");
    assert_eq!(
        local.lifecycle.attempt_drain_timeout,
        Duration::from_secs(5)
    );
    assert_eq!(local.lease.duration, Duration::from_secs(12));
    assert_eq!(
        local.dev.durability_mode,
        DevDurabilityMode::ProcessCrashSafe
    );
    assert_eq!(local.stream_store.backend, StreamStoreBackend::Disabled);
    assert_eq!(local.object_store.bucket, "dex-local");
    assert_eq!(local.dev.log_directory, options.log_dir);
    let flag_override = Config::load_local(&DevCommandOptions {
        durability: Some(DevDurabilityMode::Relaxed),
        ..single_node_options(options.data_dir.clone(), options.config.clone())
    })
    .expect("local configuration with a durability flag");
    assert_eq!(
        flag_override.dev.durability_mode,
        DevDurabilityMode::Relaxed
    );
}

#[test]
fn local_rejects_hot_standby_and_a_separate_hard_delete_store_by_its_name() {
    let temporary = tempfile::tempdir().expect("test directory");
    for (file_name, contents, rejected_field) in [
        ("hot.yaml", "standby:\n  mode: hot\n", "standby.mode"),
        (
            "hard-delete.yaml",
            "objectStore:\n  hardDeleteStore:\n    bucket: external\n",
            "objectStore.hardDeleteStore",
        ),
    ] {
        let yaml_path = temporary.path().join(file_name);
        fs::write(&yaml_path, contents).expect("write test config");
        let error = Config::load_local(&single_node_options(
            temporary.path().join("data"),
            Some(yaml_path),
        ))
        .expect_err("local runs one process on its embedded object store");
        let ConfigError::Invalid { field, message } = &error else {
            panic!("expected an invalid field, got {error}");
        };
        assert_eq!(*field, rejected_field);
        assert!(message.starts_with("local "), "{message}");
    }
}

#[test]
fn dev_rejects_a_separate_hard_delete_store_before_resolving_credentials() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("config.yaml");
    fs::write(
        &yaml_path,
        "objectStore:\n  hardDeleteStore:\n    bucket: external\n    credentialsSource: environment\n",
    )
    .expect("write test config");
    let error = Config::load_dev(&DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config: Some(yaml_path),
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("dev must reject a separate hard-delete destination");
    assert!(matches!(
        error,
        ConfigError::Invalid {
            field: "objectStore.hardDeleteStore",
            ..
        }
    ));
}

#[test]
fn hot_standby_mode_reaches_the_engine_and_cold_keeps_the_earlier_lease_poll() {
    let cold = ComponentConfigs::from_config(&valid_config(), false).expect("cold components");
    assert!(cold.hot_standby.is_none());
    assert_eq!(
        cold.engine_node.lease.held_lease_poll_limit,
        Duration::from_secs(1)
    );
    let mut configuration = Config::parse_yaml(
        "standby:\n  mode: hot\n  heldLeasePollInterval: 200ms\n  behindLagThreshold: 4s\n",
    )
    .expect("the standby section parses");
    configuration.cluster.node_id = "node-a".to_owned();
    configuration.object_store.bucket = "dex-test".to_owned();
    configuration.local_storage.directory = PathBuf::from("/tmp/dexzd-test-store");
    configuration.validate().expect("hot standby is valid");
    let hot = ComponentConfigs::from_config(&configuration, false).expect("hot components");
    let hot_standby = hot
        .hot_standby
        .expect("hot mode configures the hot standby");
    assert_eq!(hot_standby.behind_lag_threshold, Duration::from_secs(4));
    assert_eq!(
        hot.engine_node.lease.held_lease_poll_limit,
        Duration::from_millis(200)
    );
}

#[test]
fn dev_rejects_hot_standby_mode() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("config.yaml");
    fs::write(&yaml_path, "standby:\n  mode: hot\n").expect("write test config");
    let error = Config::load_dev(&DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config: Some(yaml_path),
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("dev must reject hot standby mode");
    assert!(matches!(
        error,
        ConfigError::Invalid {
            field: "standby.mode",
            ..
        }
    ));
}

#[test]
fn hard_delete_location_keys_round_trip_and_lease_is_independent_of_batch_window() {
    let mut configuration = valid_config();
    configuration.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
        bucket: "hard-delete".to_owned(),
        ..ObjectStoreLocationConfig::default()
    });
    configuration.commit.batch_window = Duration::from_secs(8);
    configuration.lease.duration = Duration::from_secs(1);
    configuration
        .validate()
        .expect("lease renewal is independent of commit batching");
    let yaml = serde_yaml_ng::to_string(&configuration).expect("serialize config");
    let parsed = Config::parse_yaml(&yaml).expect("parse all hard-delete location keys");
    assert_eq!(parsed, configuration);
    let value: serde_yaml_ng::Value = serde_yaml_ng::from_str(&yaml).expect("YAML value");
    let hard_delete = value
        .get("objectStore")
        .and_then(|store| store.get("hardDeleteStore"))
        .expect("hard-delete destination");
    let expected = serde_yaml_ng::to_value(ObjectStoreLocationConfig::default())
        .expect("default hard-delete location keys");
    assert_same_yaml_keys(hard_delete, &expected);
}

#[test]
fn load_file_reports_io_and_field_failures() {
    let temporary = tempfile::tempdir().expect("test directory");
    let missing = temporary.path().join("missing.yaml");
    assert!(matches!(
        Config::load_file(&missing),
        Err(ConfigError::Read { .. })
    ));
    let invalid = temporary.path().join("invalid.yaml");
    fs::write(&invalid, "cluster:\n  nodeId: node-a\n").expect("write test config");
    let error = Config::load_file(&invalid).expect_err("unset bucket must fail");
    assert!(matches!(
        error,
        ConfigError::Invalid {
            field: "objectStore.bucket",
            ..
        }
    ));
    let complete = temporary.path().join("complete.yaml");
    fs::write(&complete, "cluster:\n  nodeId: node-a\nobjectStore:\n  bucket: dex-test\nlocalStorage:\n  directory: /tmp/dexzd\n").expect("write complete config");
    Config::load_file(&complete).expect("load complete production config");
    let with_dev = temporary.path().join("with-dev.yaml");
    fs::write(&with_dev, "cluster:\n  nodeId: node-a\nobjectStore:\n  bucket: dex-test\nlocalStorage:\n  directory: /tmp/dexzd\ndev:\n  logDirectory: /tmp/dexzd-logs\n").expect("write config with a dev section");
    assert!(matches!(
        Config::load_file(&with_dev),
        Err(ConfigError::Invalid { field: "dev", .. })
    ));
    for durability_mode in ["strict", "processCrashSafe", "relaxed"] {
        let with_durability_mode = temporary
            .path()
            .join(format!("with-{durability_mode}.yaml"));
        fs::write(&with_durability_mode, format!("cluster:\n  nodeId: node-a\nobjectStore:\n  bucket: dex-test\nlocalStorage:\n  directory: /tmp/dexzd\ndev:\n  durabilityMode: {durability_mode}\n")).expect("write config with a dev durability mode");
        Config::load_file(&with_durability_mode)
            .expect("a serve configuration copied from either example keeps loading");
    }
}

#[test]
fn every_field_constraint_names_the_rejected_yaml_path() {
    let cases: Vec<InvalidConfigCase> = vec![
        ("cluster.nodeId", |config| config.cluster.node_id.clear()),
        ("cluster.nodeId", |config| {
            config.cluster.node_id = "Node_A".to_owned()
        }),
        ("cluster.nodeId", |config| {
            config.cluster.node_id = "a".repeat(64)
        }),
        ("cluster.partitionCount", |config| {
            config.cluster.partition_count = 3
        }),
        ("cluster.partitionCount", |config| {
            config.cluster.partition_count = 131_072
        }),
        ("objectStore.region", |config| {
            config.object_store.region.clear()
        }),
        ("objectStore.bucket", |config| {
            config.object_store.bucket.clear()
        }),
        ("objectStore.endpoint", |config| {
            config.object_store.endpoint = "ftp://server".to_owned()
        }),
        ("objectStore.prefix", |config| {
            config.object_store.prefix = "/unsafe".to_owned()
        }),
        ("objectStore.credentialsSource", |config| {
            config.object_store.credentials_source = CredentialSource::Environment
        }),
        ("objectStore.hardDeleteStore.bucket", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig::default())
        }),
        ("objectStore.hardDeleteStore.region", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                region: String::new(),
                ..ObjectStoreLocationConfig::default()
            })
        }),
        ("objectStore.hardDeleteStore.endpoint", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                endpoint: "ftp://invalid".to_owned(),
                ..ObjectStoreLocationConfig::default()
            })
        }),
        ("objectStore.hardDeleteStore.prefix", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                prefix: "/invalid".to_owned(),
                ..ObjectStoreLocationConfig::default()
            })
        }),
        ("objectStore.hardDeleteStore.credentialsSource", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                credentials_source: CredentialSource::Environment,
                ..ObjectStoreLocationConfig::default()
            })
        }),
        ("localStorage.directory", |config| {
            config.local_storage.directory = PathBuf::new()
        }),
        ("localStorage.blockCacheBytes", |config| {
            config.local_storage.block_cache_bytes = 0
        }),
        ("localStorage.maxWalBytes", |config| {
            config.local_storage.max_wal_bytes = 64 * 1024 * 1024 - 1
        }),
        ("localStorage.writeBufferBytes", |config| {
            config.local_storage.write_buffer_bytes = 0
        }),
        ("localStorage.writeBufferBytes", |config| {
            config.local_storage.write_buffer_bytes = config.local_storage.max_wal_bytes + 1
        }),
        ("localStorage.maxBackgroundJobs", |config| {
            config.local_storage.max_background_jobs = Some(0)
        }),
        ("localStorage.maxSubcompactions", |config| {
            config.local_storage.max_subcompactions = 0
        }),
        ("commit.batchWindow", |config| {
            config.commit.batch_window = Duration::ZERO
        }),
        ("commit.batchWriteDeadline", |config| {
            config.commit.batch_write_deadline = Duration::ZERO
        }),
        ("commit.maxInFlight", |config| {
            config.commit.max_in_flight = 0
        }),
        ("commit.sealAtBytes", |config| {
            config.commit.seal_at_bytes = 0
        }),
        ("commit.multipartThresholdBytes", |config| {
            config.commit.multipart_threshold_bytes = 4 * 1024 * 1024
        }),
        ("commit.maxBatchRecords", |config| {
            config.commit.max_batch_records = 0
        }),
        ("commit.maxUnappliedBytes", |config| {
            config.commit.max_unapplied_bytes = 0
        }),
        ("commit.applierLanes", |config| {
            config.commit.applier_lanes = Some(config.cluster.partition_count + 1)
        }),
        ("commit.applierQueueFrames", |config| {
            config.commit.applier_queue_frames = 0
        }),
        ("lease.duration", |config| {
            config.lease.duration = Duration::ZERO
        }),
        ("snapshot.logThresholdBytes", |config| {
            config.snapshot.log_threshold_bytes = 0
        }),
        ("snapshot.interval", |config| {
            config.snapshot.interval = Duration::ZERO
        }),
        ("snapshot.retainedCount", |config| {
            config.snapshot.retained_count = 0
        }),
        ("snapshot.logDeletionDelay", |config| {
            config.snapshot.log_deletion_delay = Duration::ZERO
        }),
        ("recovery.readAheadBatches", |config| {
            config.recovery.read_ahead_batches = 0
        }),
        ("recovery.readAheadBatches", |config| {
            config.recovery.read_ahead_batches = 1_025
        }),
        ("recovery.readAheadBytes", |config| {
            config.recovery.read_ahead_bytes = 0
        }),
        ("recovery.startupReadRetryBudget", |config| {
            config.recovery.startup_read_retry_budget = Duration::ZERO
        }),
        ("history.pruneChunkSize", |config| {
            config.history.prune_chunk_size = config.history.window_events + 1
        }),
        ("history.pruneChunkSize", |config| {
            config.history.window_events = 0;
            config.history.prune_chunk_size = 0;
        }),
        ("history.checkpointRowWriteBytesThreshold", |config| {
            config.history.checkpoint_row_write_bytes_threshold = 0
        }),
        ("history.checkpointCommandThreshold", |config| {
            config.history.checkpoint_command_threshold = 0
        }),
        ("history.segmentTargetBytes", |config| {
            config.history.segment_target_bytes = 0
        }),
        ("history.segmentTargetBytes", |config| {
            config.history.segment_target_bytes = 256 * 1024 * 1024 + 1
        }),
        ("history.uploadConcurrency", |config| {
            config.history.upload_concurrency = 0
        }),
        ("history.uploadConcurrency", |config| {
            config.history.upload_concurrency = 1025
        }),
        ("history.uploadMinConcurrency", |config| {
            config.history.upload_min_concurrency = 0
        }),
        ("history.uploadMinConcurrency", |config| {
            config.history.upload_min_concurrency = 1025
        }),
        ("history.uploadMaxInFlightBytes", |config| {
            config.history.upload_max_in_flight_bytes = 1024 * 1024 - 1
        }),
        ("history.uploadMaxInFlightBytes", |config| {
            config.history.upload_max_in_flight_bytes = 64 * 1024 * 1024 * 1024 + 1
        }),
        ("history.objectReadConcurrency", |config| {
            config.history.object_read_concurrency = 0
        }),
        ("history.objectReadConcurrency", |config| {
            config.history.object_read_concurrency = 1025
        }),
        ("history.readCacheDirectory", |config| {
            config.history.read_cache_directory =
                Some(config.local_storage.directory.join("history-read-cache"));
        }),
        ("history.readCacheDirectory", |config| {
            config.history.read_cache_directory = Some(config.local_storage.directory.clone());
        }),
        ("values.maxValueBytes", |config| {
            config.values.max_value_bytes = 0
        }),
        ("values.wireInlineThresholdBytes", |config| {
            config.values.wire_inline_threshold_bytes = config.values.max_value_bytes
        }),
        ("values.blobDbMinValueBytes", |config| {
            config.values.blob_db_min_value_bytes = 10
        }),
        ("retention.closedFlowDuration", |config| {
            config.retention.closed_flow_duration = Duration::ZERO
        }),
        ("api.listen", |config| {
            config.api.listen = SocketAddr::from((Ipv4Addr::LOCALHOST, 0))
        }),
        ("api.grpcMaxMessageBytes", |config| {
            config.api.grpc_max_message_bytes = config.values.max_value_bytes
        }),
        ("api.maxWaitSeconds", |config| {
            config.api.max_wait_seconds = 0
        }),
        ("api.defaultRpcTimeout", |config| {
            config.api.default_rpc_timeout = Duration::ZERO
        }),
        ("matching.dispatchWait", |config| {
            config.matching.dispatch_wait = Duration::ZERO
        }),
        ("matching.stickyWait", |config| {
            config.matching.sticky_wait = Duration::from_secs(11)
        }),
        ("matching.syncMatchWait", |config| {
            config.matching.sync_match_wait = Duration::ZERO
        }),
        ("matching.maxConcurrentTasksCap", |config| {
            config.matching.max_concurrent_tasks_cap = 0
        }),
        ("matching.maxStreams", |config| {
            config.matching.max_streams = 1
        }),
        ("matching.maxQueueLength", |config| {
            config.matching.max_queue_length = 0
        }),
        ("matching.maxFlowTypes", |config| {
            config.matching.max_flow_types = 0
        }),
        ("matching.maxFlowTypeLength", |config| {
            config.matching.max_flow_type_length = 0
        }),
        ("matching.pingInterval", |config| {
            config.matching.ping_interval = Duration::ZERO
        }),
        ("flowDefinitions.maxDefinitionBytes", |config| {
            config.flow_definitions.max_definition_bytes = 0
        }),
        ("matching.unsupportedTypeCacheEntries", |config| {
            config.matching.unsupported_type_cache_entries = 0
        }),
        ("streamStore.maxMessageBytes", |config| {
            config.stream_store.max_message_bytes = 0
        }),
        ("streamStore.maxReadMessages", |config| {
            config.stream_store.max_read_messages = 1_001
        }),
        ("streamStore.trimTriggerPercent", |config| {
            config.stream_store.trim_trigger_percent = 0
        }),
        ("streamStore.trimTargetPercent", |config| {
            config.stream_store.trim_target_percent = 90
        }),
        ("streamStore.maxTotalBytes", |config| {
            config.stream_store.max_total_bytes = 0
        }),
        ("streamStore.maxStreamCapacityBytes", |config| {
            config.stream_store.max_stream_capacity_bytes = 2 << 30
        }),
        ("streamStore.backgroundTrimBatchSize", |config| {
            config.stream_store.background_trim_batch_size = 0
        }),
        ("streamStore.trimBatchYieldTime", |config| {
            config.stream_store.trim_batch_yield_time = Duration::ZERO
        }),
        ("streamStore.trimWorkers", |config| {
            config.stream_store.trim_workers = 0
        }),
        ("search.builtinScanBudgetDocuments", |config| {
            config.search.builtin_scan_budget_documents = 0
        }),
        ("search.paradeDbConnectionString", |config| {
            config.search.backend = SearchBackend::Paradedb
        }),
        ("search.paradeDbConnectionPoolSize", |config| {
            config.search.parade_db_connection_pool_size = 0
        }),
        ("search.paradeDbSchema", |config| {
            config.search.parade_db_schema.clear()
        }),
        ("search.paradeDbSchema", |config| {
            config.search.parade_db_schema = "dex,public".to_owned()
        }),
        ("search.readYourWritesWait", |config| {
            config.search.read_your_writes_wait = Duration::ZERO
        }),
        ("search.outboxBatchSize", |config| {
            config.search.outbox_batch_size = 0
        }),
        ("search.outboxPollInterval", |config| {
            config.search.outbox_poll_interval = Duration::ZERO
        }),
        ("search.outboxAckInterval", |config| {
            config.search.outbox_ack_interval = Duration::ZERO
        }),
        ("search.outboxMaxAckEntries", |config| {
            config.search.outbox_max_ack_entries = config.search.outbox_batch_size - 1
        }),
        ("limits.maxFlowStateBytes", |config| {
            config.limits.max_flow_state_bytes = 1
        }),
        ("limits.maxChannelMessages", |config| {
            config.limits.max_channel_messages = 0
        }),
        ("limits.maxConcurrentStepsPerFlow", |config| {
            config.limits.max_concurrent_steps_per_flow = 0
        }),
        ("limits.maxSpeculativeCommandsPerFlow", |config| {
            config.limits.max_speculative_commands_per_flow = 0
        }),
        ("limits.maxSpeculativeBytesPerNode", |config| {
            config.limits.max_speculative_bytes_per_node = 1
        }),
        ("limits.maxLongPollWaitersPerNode", |config| {
            config.limits.max_long_poll_waiters_per_node = 0
        }),
        ("limits.maxLongPollWaitersPerFlow", |config| {
            config.limits.max_long_poll_waiters_per_flow = 100_001
        }),
        ("limits.maxInFlightRpcsPerNode", |config| {
            config.limits.max_in_flight_rpcs_per_node = 0
        }),
        ("limits.maxRequestIdsPerRun", |config| {
            config.limits.max_request_ids_per_run = 0
        }),
        ("limits.maxChildFlowResultBytes", |config| {
            config.limits.max_child_flow_result_bytes = 0
        }),
        ("limits.maxFlowIdBytes", |config| {
            config.limits.max_flow_id_bytes = 0
        }),
        ("dev.s3DataDirectory", |config| {
            config.dev.data_directory = PathBuf::from("/tmp/dev")
        }),
        ("standby.heldLeasePollInterval", |config| {
            config.standby.held_lease_poll_interval = Duration::ZERO
        }),
        ("standby.behindLagThreshold", |config| {
            config.standby.behind_lag_threshold = Duration::ZERO
        }),
        ("standby.stepDownHoldOff", |config| {
            config.standby.step_down_hold_off = Duration::ZERO
        }),
        ("standby.stepDownHoldOff", |config| {
            config.standby.mode = StandbyMode::Hot;
            config.lease.fail_if_held = false;
            config.standby.step_down_hold_off = Duration::from_millis(1750);
        }),
        ("standby.mode", |config| {
            config.standby.mode = StandbyMode::Hot;
            config.lease.fail_if_held = true;
        }),
    ];
    for (expected_field, mutate) in cases {
        let mut configuration = valid_config();
        mutate(&mut configuration);
        let error = configuration.validate().expect_err(expected_field);
        match error {
            ConfigError::Invalid { field, .. } => assert_eq!(field, expected_field),
            other => panic!("expected field validation, got {other:?}"),
        }
    }
    valid_config().validate().expect("valid configuration");
    let mut short_cold_hold_off = valid_config();
    short_cold_hold_off.standby.step_down_hold_off = Duration::from_millis(1750);
    short_cold_hold_off
        .validate()
        .expect("a cold standby has no lagging delay for the hold-off to exceed");
    let mut separate_hard_delete = valid_config();
    separate_hard_delete.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
        bucket: "hard-delete".to_owned(),
        prefix: "private/".to_owned(),
        ..ObjectStoreLocationConfig::default()
    });
    separate_hard_delete
        .validate()
        .expect("valid separate hard-delete destination");
}

/// A Go Dex Server configuration file with sections dex-server-zd ignores.
const GO_ATTRIBUTE_STORE_YAML: &str = "log:\n  level: info\ninterpreter:\n  temporal:\n    hostPort: localhost:7233\nattributeStore:\n  stores:\n    orders:\n      type: postgres\n      dsn: postgres://dex:secret@db.example.com/app?sslmode=verify-full\n      tableName: public.orders\n      rowKey: order-{order_id}\n      columnNaming: snake_case\n      attributeMaps:\n        Items:\n          tableName: public.order_items\n          instanceKeyColumn: item_key\n  schemaSyncInterval: 0s\n  syncBatchSize: 0\n  syncRetryPolicy:\n    initialInterval: 0s\n    backoffCoefficient: 0\n    totalDuration: 168h\n";

fn attribute_store_config_with(yaml_store_fields: &str) -> Config {
    let mut configuration = valid_config();
    configuration.attribute_store = Config::parse_yaml(&format!(
        "attributeStore:\n  stores:\n    orders:\n{yaml_store_fields}"
    ))
    .expect("store YAML parses")
    .attribute_store;
    configuration
}

#[test]
fn attribute_store_section_uses_go_keys_and_zero_defaults() {
    let defaults = Config::default().attribute_store;
    assert!(defaults.stores.is_empty());
    assert_eq!(defaults.schema_sync_interval, Duration::from_secs(60));
    assert_eq!(defaults.sync_batch_size, 100);
    assert_eq!(defaults.sync_attempt_timeout, Duration::from_secs(30));
    assert_eq!(
        defaults.sync_retry_policy.initial_interval,
        Duration::from_millis(100)
    );
    assert_eq!(
        defaults.sync_retry_policy.maximum_interval,
        Duration::from_secs(30)
    );
    assert!((defaults.sync_retry_policy.backoff_coefficient - 2.0).abs() < f64::EPSILON);
    assert_eq!(defaults.sync_retry_policy.maximum_attempts, 0);
    assert_eq!(
        defaults.sync_retry_policy.total_duration,
        Duration::from_secs(3600)
    );

    let document: serde_yaml_ng::Value =
        serde_yaml_ng::from_str(GO_ATTRIBUTE_STORE_YAML).expect("Go YAML");
    let mut configuration = valid_config();
    configuration.attribute_store = serde_yaml_ng::from_value(
        document
            .get("attributeStore")
            .cloned()
            .expect("attributeStore section"),
    )
    .expect("the Go attributeStore section parses");
    configuration.validate().expect("the Go section is valid");
    let attribute_store = &configuration.attribute_store;
    let store = &attribute_store.stores["orders"];
    assert_eq!(store.store_type, AttributeStoreType::Postgres);
    assert_eq!(store.column_naming, AttributeStoreColumnNaming::SnakeCase);
    assert_eq!(store.row_key, "order-{order_id}");
    assert_eq!(
        store.attribute_maps["Items"].instance_key_column,
        "item_key"
    );
    assert_eq!(store.fencing_table_name, "dexzd_attribute_sync_fencing");
    assert_eq!(
        attribute_store.effective_schema_sync_interval(),
        Duration::from_secs(60)
    );
    assert_eq!(attribute_store.effective_sync_batch_size(), 100);
    let policy = attribute_store.effective_sync_retry_policy();
    assert_eq!(policy.initial_interval, Duration::from_millis(100));
    assert!((policy.backoff_coefficient - 2.0).abs() < f64::EPSILON);
    assert_eq!(policy.total_duration, Duration::from_secs(168 * 3600));

    let debug = format!("{configuration:?}");
    assert!(!debug.contains("secret"), "{debug}");
    let serialized = serde_yaml_ng::to_string(&configuration).expect("serialize");
    assert!(!serialized.contains("secret"));

    let null_policy = Config::parse_yaml("attributeStore:\n  syncRetryPolicy: null\n")
        .expect("a null retry policy means every default");
    assert_eq!(
        null_policy.attribute_store.sync_retry_policy,
        defaults.sync_retry_policy
    );
    let exact_names = attribute_store_config_with(
        "      type: postgres\n      dsn: postgres://localhost/app\n      tableName: orders\n      columnNaming: \"\"\n",
    );
    assert_eq!(
        exact_names.attribute_store.stores["orders"].column_naming,
        AttributeStoreColumnNaming::Exact
    );
    exact_names
        .validate()
        .expect("exact column names are valid");
}

#[test]
fn attribute_store_validation_accepts_only_postgres_with_go_rules() {
    let cases: [(&str, &str, &str); 9] = [
        (
            "      type: mysql\n      dsn: root@tcp(localhost)/app\n      tableName: orders\n",
            "type",
            "mysql is not supported by dex-server-zd; only postgres is supported",
        ),
        (
            "      type: mongodb\n      dsn: mongodb://localhost\n      databaseName: app\n      collectionName: orders\n",
            "type",
            "mongodb is not supported by dex-server-zd; only postgres is supported",
        ),
        (
            "      dsn: postgres://localhost/app\n      tableName: orders\n",
            "type",
            "required",
        ),
        (
            "      type: postgres\n      tableName: orders\n",
            "dsn",
            "DEX_ZD_ATTRIBUTE_STORE_DSN_ORDERS",
        ),
        (
            "      type: postgres\n      dsn: postgres://localhost/app\n",
            "tableName",
            "required",
        ),
        (
            "      type: postgres\n      dsn: postgres://localhost/app\n      tableName: db.public.orders\n",
            "tableName",
            "at most 2",
        ),
        (
            "      type: postgres\n      dsn: postgres://localhost/app\n      tableName: orders\n      flowIdColumn: flow_id\n",
            "flowIdColumn",
            "warehouse",
        ),
        (
            "      type: postgres\n      dsn: postgres://localhost/app\n      tableName: orders\n      attributeMaps:\n        Items/All:\n          tableName: items\n          instanceKeyColumn: item_key\n",
            "attributeMaps",
            "no '/'",
        ),
        (
            "      type: postgres\n      dsn: postgres://localhost/app\n      tableName: orders\n      fencingTableName: \"\"\n",
            "fencingTableName",
            "invalid identifier",
        ),
    ];
    for (store_fields, expected_field, expected_message) in cases {
        let error = attribute_store_config_with(store_fields)
            .validate()
            .expect_err(store_fields);
        match &error {
            ConfigError::InvalidAttributeStore {
                store_name,
                field,
                message,
            } => {
                assert_eq!(store_name, "orders");
                assert_eq!(*field, expected_field, "{store_fields}");
                assert!(message.contains(expected_message), "{message}");
            }
            other => panic!("expected an Attribute Store field error, got {other:?}"),
        }
        assert!(
            error
                .to_string()
                .starts_with(&format!("attributeStore.stores.orders.{expected_field}: "))
        );
    }
    let mut configuration = valid_config();
    configuration
        .attribute_store
        .sync_retry_policy
        .backoff_coefficient = -1.0;
    assert!(matches!(
        configuration.validate(),
        Err(ConfigError::Invalid {
            field: "attributeStore.syncRetryPolicy.backoffCoefficient",
            ..
        })
    ));
    let mut configuration = valid_config();
    configuration
        .attribute_store
        .sync_retry_policy
        .maximum_interval = Duration::from_millis(50);
    assert!(matches!(
        configuration.validate(),
        Err(ConfigError::Invalid {
            field: "attributeStore.syncRetryPolicy.maximumInterval",
            ..
        })
    ));
    assert!(matches!(
        Config::parse_yaml("attributeStore:\n  stores:\n    orders:\n      type: oracle\n"),
        Err(ConfigError::Yaml { .. })
    ));
    assert_eq!(
        dsn_environment_variable("order-store.v2"),
        "DEX_ZD_ATTRIBUTE_STORE_DSN_ORDER_STORE_V2"
    );
}

#[test]
fn configured_attribute_stores_reach_request_validation() {
    let configuration = attribute_store_config_with(
        "      type: postgres\n      dsn: postgres://localhost/app\n      tableName: orders\n",
    );
    configuration.validate().expect("valid store");
    let components =
        ComponentConfigs::from_config(&configuration, false).expect("component config");
    assert!(
        components
            .validation()
            .attribute_store_names
            .contains("orders")
    );
    assert_eq!(components.validation().attribute_store_names.len(), 1);
    let without_stores =
        ComponentConfigs::from_config(&valid_config(), false).expect("component config");
    assert!(without_stores.validation().attribute_store_names.is_empty());
}

#[test]
fn dev_reads_the_attribute_store_section_of_a_go_configuration_file() {
    let temporary = tempfile::tempdir().expect("test directory");
    let go_config = temporary.path().join("dex.yaml");
    fs::write(&go_config, GO_ATTRIBUTE_STORE_YAML).expect("write Go config");
    let options = DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config: None,
        attribute_store_config: Some(go_config.clone()),
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    };
    let configuration = Config::load_dev(&options).expect("dev configuration");
    assert_eq!(
        configuration.attribute_store.stores["orders"].table_name,
        "public.orders"
    );

    let zd_config = temporary.path().join("zd.yaml");
    fs::write(&zd_config, "attributeStore:\n  syncBatchSize: 10\n").expect("write zd config");
    let conflict = Config::load_dev(&DevCommandOptions {
        config: Some(zd_config),
        attribute_store_config: Some(go_config),
        durability: None,
        data_dir: temporary.path().join("data"),
        listen: options.listen,
        log_dir: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("the section may come from only one file");
    assert!(matches!(
        conflict,
        ConfigError::Invalid {
            field: "attributeStore",
            ..
        }
    ));

    let without_stores = temporary.path().join("empty.yaml");
    fs::write(&without_stores, "log:\n  level: info\n").expect("write config");
    let empty = Config::load_dev(&DevCommandOptions {
        attribute_store_config: Some(without_stores),
        durability: None,
        data_dir: temporary.path().join("data"),
        listen: options.listen,
        log_dir: None,
        config: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("a file without stores is rejected");
    assert!(matches!(
        empty,
        ConfigError::Invalid {
            field: "attributeStore.stores",
            ..
        }
    ));
}

#[test]
fn postgres_configuration_parses_validates_and_redacts_credentials() {
    let mut config = valid_config();
    config.search = super::SearchConfig {
        backend: SearchBackend::Postgres,
        postgres_connection_string: "postgres://role:private-password@localhost/dex".into(),
        ..Default::default()
    };
    config.validate().unwrap();
    assert_eq!(config.search.postgres_connection_pool_size, 10);
    assert_eq!(config.search.postgres_schema, "public");
    let serialized = serde_yaml_ng::to_string(&config.search).unwrap();
    assert!(serialized.contains("postgresConnectionString: '[redacted]'"));
    assert!(!serialized.contains("private-password"));
    assert!(!format!("{:?}", config.search).contains("private-password"));
    let parsed: super::SearchConfig = serde_yaml_ng::from_str("backend: postgres\npostgresConnectionString: postgres://localhost/dex\npostgresSchema: visibility\npostgresConnectionPoolSize: 3\n").unwrap();
    assert_eq!(parsed.backend, SearchBackend::Postgres);
    assert_eq!(parsed.postgres_schema, "visibility");
    for (field, mutate) in [
        (
            "search.postgresConnectionString",
            (|config: &mut Config| config.search.postgres_connection_string.clear())
                as fn(&mut Config),
        ),
        (
            "search.postgresConnectionPoolSize",
            |config: &mut Config| config.search.postgres_connection_pool_size = 0,
        ),
        ("search.postgresSchema", |config: &mut Config| {
            config.search.postgres_schema = "invalid,schema".into()
        }),
    ] {
        let mut invalid = config.clone();
        mutate(&mut invalid);
        assert!(invalid.validate().unwrap_err().to_string().contains(field));
    }
    let components = ComponentConfigs::from_config(&config, false).unwrap();
    assert!(
        components
            .flow_coordination
            .validation
            .keyword_value_limit
            .is_some()
    );
}

#[test]
fn postgres_connection_string_uses_environment_only_when_configuration_is_empty() {
    const CHILD_MARKER: &str = "DEX_ZD_TEST_POSTGRES_ENVIRONMENT";
    if std::env::var_os(CHILD_MARKER).is_some() {
        let directory = tempfile::TempDir::new().unwrap();
        let path = directory.path().join("postgres.yaml");
        for (configured, expected) in [
            ("", "postgres://environment/dex"),
            ("postgres://configured/dex", "postgres://configured/dex"),
        ] {
            let mut config = valid_config();
            config.object_store.credentials_source = CredentialSource::Anonymous;
            config.search.backend = SearchBackend::Postgres;
            config.search.postgres_connection_string = configured.into();
            let mut value = serde_yaml_ng::to_value(config).unwrap();
            value["search"]["postgresConnectionString"] =
                serde_yaml_ng::Value::String(configured.into());
            fs::write(&path, serde_yaml_ng::to_string(&value).unwrap()).unwrap();
            assert_eq!(
                Config::load_file(&path)
                    .unwrap()
                    .search
                    .postgres_connection_string,
                expected
            );
        }
        return;
    }
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "config::tests::postgres_connection_string_uses_environment_only_when_configuration_is_empty"])
        .env(CHILD_MARKER, "1")
        .env("DEX_ZD_POSTGRES_CONNECTION_STRING", "postgres://environment/dex")
        .status().unwrap();
    assert!(status.success());
}

fn azure_blob_config() -> Config {
    let mut configuration = Config::parse_yaml(
        "cluster:\n  nodeId: node-a\nobjectStore:\n  provider: azureBlob\n  azureAccount: dexaccount\n  bucket: dex-container\n  prefix: cluster-a\nlocalStorage:\n  directory: /tmp/dexzd-test-store\n",
    )
    .expect("an azureBlob configuration parses");
    configuration.object_store.azure_blob_credentials =
        Some(dexzd_object_store::AzureBlobCredentials::ManagedIdentity {
            client_id: None,
            endpoint: None,
        });
    configuration
}

fn google_cloud_storage_config() -> Config {
    let mut configuration = Config::parse_yaml(
        "cluster:\n  nodeId: node-a\nobjectStore:\n  provider: googleCloudStorage\n  bucket: dex-bucket\nlocalStorage:\n  directory: /tmp/dexzd-test-store\n",
    )
    .expect("a googleCloudStorage configuration parses");
    configuration.object_store.google_cloud_storage_credentials = Some(
        dexzd_object_store::GoogleCloudStorageCredentials::ApplicationDefault {
            credentials_file: None,
        },
    );
    configuration
}

#[test]
fn azure_blob_and_google_cloud_storage_providers_parse_and_validate() {
    let azure = azure_blob_config();
    assert_eq!(azure.object_store.provider, ObjectStoreProvider::AzureBlob);
    assert_eq!(azure.object_store.azure_account, "dexaccount");
    azure
        .validate()
        .expect("a resolved azureBlob configuration is valid");
    let gcs = google_cloud_storage_config();
    assert_eq!(
        gcs.object_store.provider,
        ObjectStoreProvider::GoogleCloudStorage
    );
    gcs.validate()
        .expect("a resolved googleCloudStorage configuration is valid");
    assert!(
        serde_yaml_ng::to_string(&azure)
            .expect("the configuration serializes")
            .contains("provider: azureBlob")
    );
    assert!(
        serde_yaml_ng::to_string(&gcs)
            .expect("the configuration serializes")
            .contains("provider: googleCloudStorage")
    );
    assert!(Config::parse_yaml("objectStore:\n  provider: azure\n").is_err());
}

#[test]
fn azure_blob_and_google_cloud_storage_settings_name_the_rejected_yaml_path() {
    let cases: Vec<InvalidBuiltConfigCase> = vec![
        ("objectStore.azureAccount", || {
            let mut config = azure_blob_config();
            config.object_store.azure_account.clear();
            config
        }),
        ("objectStore.azureAccount", || {
            let mut config = azure_blob_config();
            config.object_store.azure_account = "Dex.Account".to_owned();
            config
        }),
        ("objectStore.azureAccount", || {
            let mut config = google_cloud_storage_config();
            config.object_store.azure_account = "dexaccount".to_owned();
            config
        }),
        ("objectStore.azureAccount", || {
            let mut config = valid_config();
            config.object_store.azure_account = "dexaccount".to_owned();
            config
        }),
        ("objectStore.endpoint", || {
            let mut config = azure_blob_config();
            config.object_store.endpoint = "https://dexaccount.blob.core.windows.net".to_owned();
            config
        }),
        ("objectStore.forcePathStyle", || {
            let mut config = google_cloud_storage_config();
            config.object_store.force_path_style = true;
            config
        }),
        ("objectStore.credentialsSource", || {
            let mut config = google_cloud_storage_config();
            config.object_store.credentials_source = CredentialSource::Anonymous;
            config
        }),
        ("objectStore.credentialsSource", || {
            let mut config = azure_blob_config();
            config.object_store.azure_blob_credentials = None;
            config
        }),
        ("objectStore.hardDeleteStore.provider", || {
            let mut config = valid_config();
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                provider: Some(ObjectStoreProvider::Db9),
                bucket: "hard-delete".to_owned(),
                ..ObjectStoreLocationConfig::default()
            });
            config
        }),
        ("objectStore.hardDeleteStore.azureAccount", || {
            let mut config = valid_config();
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                provider: Some(ObjectStoreProvider::AzureBlob),
                bucket: "hard-delete".to_owned(),
                azure_blob_credentials: Some(
                    dexzd_object_store::AzureBlobCredentials::ManagedIdentity {
                        client_id: None,
                        endpoint: None,
                    },
                ),
                ..ObjectStoreLocationConfig::default()
            });
            config
        }),
        ("objectStore.hardDeleteStore.credentialsSource", || {
            let mut config = valid_config();
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                provider: Some(ObjectStoreProvider::GoogleCloudStorage),
                bucket: "hard-delete".to_owned(),
                ..ObjectStoreLocationConfig::default()
            });
            config
        }),
    ];
    for (expected_field, build) in cases {
        match build().validate() {
            Err(ConfigError::Invalid { field, .. }) => assert_eq!(field, expected_field),
            other => panic!("{expected_field} must be rejected, got {other:?}"),
        }
    }
}

fn aliyun_oss_config() -> Config {
    let mut configuration = valid_config();
    configuration.object_store.provider = ObjectStoreProvider::AliyunOss;
    configuration.object_store.endpoint = "https://s3.oss-cn-hangzhou.aliyuncs.com".to_owned();
    configuration.object_store.region = "cn-hangzhou".to_owned();
    configuration
}

#[test]
fn version_discovery_defaults_to_list_for_aliyun_oss_and_head_for_tencent_cos() {
    let parsed = Config::parse_yaml("objectStore:\n  versionDiscovery: head\n")
        .expect("versionDiscovery parses");
    assert_eq!(
        parsed.object_store.version_discovery,
        Some(ObjectStoreVersionDiscovery::Head)
    );
    assert!(Config::parse_yaml("objectStore:\n  versionDiscovery: headProbing\n").is_err());
    let with_discovery = |mut configuration: Config, version_discovery| {
        configuration.object_store.version_discovery = version_discovery;
        configuration
    };
    for (configuration, provider, expected) in [
        (
            aliyun_oss_config(),
            ObjectStoreProvider::AliyunOss,
            VersionDiscovery::Listing,
        ),
        (
            with_discovery(aliyun_oss_config(), Some(ObjectStoreVersionDiscovery::List)),
            ObjectStoreProvider::AliyunOss,
            VersionDiscovery::Listing,
        ),
        (
            with_discovery(aliyun_oss_config(), Some(ObjectStoreVersionDiscovery::Head)),
            ObjectStoreProvider::AliyunOss,
            VersionDiscovery::HeadProbing,
        ),
        (
            tencent_cos_config(),
            ObjectStoreProvider::TencentCos,
            VersionDiscovery::HeadProbing,
        ),
        (
            with_discovery(
                tencent_cos_config(),
                Some(ObjectStoreVersionDiscovery::Head),
            ),
            ObjectStoreProvider::TencentCos,
            VersionDiscovery::HeadProbing,
        ),
    ] {
        configuration
            .validate()
            .expect("the version discovery is valid");
        assert_eq!(
            configuration.object_store.version_discovery_for(provider),
            expected,
            "{:?}",
            configuration.object_store.version_discovery
        );
    }
}

#[test]
fn version_discovery_is_rejected_where_no_store_keeps_versions_and_list_with_tencent_cos() {
    let message_of = |configuration: Config| match configuration.validate() {
        Err(ConfigError::Invalid {
            field: "objectStore.versionDiscovery",
            message,
        }) => message,
        other => panic!("expected an invalid objectStore.versionDiscovery: {other:?}"),
    };
    let mut tencent_cos = tencent_cos_config();
    tencent_cos.object_store.version_discovery = Some(ObjectStoreVersionDiscovery::List);
    assert!(message_of(tencent_cos).contains("must be head with tencentCOS"));
    for version_discovery in [
        ObjectStoreVersionDiscovery::List,
        ObjectStoreVersionDiscovery::Head,
    ] {
        let mut s3 = valid_config();
        s3.object_store.version_discovery = Some(version_discovery);
        assert!(message_of(s3).contains("must be unset"));
    }
    let mut aliyun_oss_with_tencent_cos_hard_delete = aliyun_oss_config();
    aliyun_oss_with_tencent_cos_hard_delete
        .object_store
        .hard_delete_store = Some(ObjectStoreLocationConfig {
        provider: Some(ObjectStoreProvider::TencentCos),
        endpoint: "https://cos.ap-guangzhou.myqcloud.com".to_owned(),
        region: "ap-guangzhou".to_owned(),
        bucket: "hard-delete".to_owned(),
        ..ObjectStoreLocationConfig::default()
    });
    aliyun_oss_with_tencent_cos_hard_delete
        .object_store
        .version_discovery = Some(ObjectStoreVersionDiscovery::List);
    assert!(message_of(aliyun_oss_with_tencent_cos_hard_delete).contains("must be head"));
    let mut s3_with_aliyun_oss_hard_delete = valid_config();
    s3_with_aliyun_oss_hard_delete
        .object_store
        .hard_delete_store = Some(ObjectStoreLocationConfig {
        provider: Some(ObjectStoreProvider::AliyunOss),
        endpoint: "https://s3.oss-cn-hangzhou.aliyuncs.com".to_owned(),
        region: "cn-hangzhou".to_owned(),
        bucket: "hard-delete".to_owned(),
        ..ObjectStoreLocationConfig::default()
    });
    s3_with_aliyun_oss_hard_delete
        .object_store
        .version_discovery = Some(ObjectStoreVersionDiscovery::Head);
    s3_with_aliyun_oss_hard_delete
        .validate()
        .expect("an aliyunOSS hardDeleteStore keeps versions");
}

#[test]
fn max_concurrent_version_reads_defaults_to_sixteen_and_accepts_limits_in_range() {
    let object_store_yaml = "objectStore:\n  provider: aliyunOSS\n  endpoint: https://s3.oss-cn-hangzhou.aliyuncs.com\n  bucket: dex-test\n";
    let mut config = valid_config();
    config.object_store = Config::parse_yaml(object_store_yaml)
        .expect("parse config without a read limit")
        .object_store;
    config.validate().expect("the default read limit is valid");
    assert_eq!(config.object_store.max_concurrent_version_reads, None);
    assert_eq!(
        config
            .object_store
            .versioned_store_config_for(ObjectStoreProvider::AliyunOss)
            .max_concurrent_version_reads
            .get(),
        16
    );
    for limit in [1, 4, 256] {
        let yaml = format!("{object_store_yaml}  maxConcurrentVersionReads: {limit}\n");
        config.object_store = Config::parse_yaml(&yaml)
            .expect("parse read limit")
            .object_store;
        config.validate().expect("the read limit is in range");
        assert_eq!(
            config.object_store.max_concurrent_version_reads,
            Some(limit)
        );
        assert_eq!(
            config
                .object_store
                .versioned_store_config_for(ObjectStoreProvider::AliyunOss)
                .max_concurrent_version_reads
                .get(),
            limit
        );
    }
}

#[test]
fn max_concurrent_version_reads_rejects_limits_outside_range_or_without_versioned_store() {
    for (provider_config, limit, expected_message) in [
        (
            "  provider: aliyunOSS\n  endpoint: https://s3.oss-cn-hangzhou.aliyuncs.com\n",
            0,
            "must be between 1 and 256 when set",
        ),
        (
            "  provider: tencentCOS\n  endpoint: https://cos.ap-guangzhou.myqcloud.com\n",
            257,
            "must be between 1 and 256 when set",
        ),
        ("  provider: s3\n", 4, "must be unset unless"),
    ] {
        let yaml = format!(
            "objectStore:\n  bucket: dex-test\n{provider_config}  maxConcurrentVersionReads: {limit}\n"
        );
        let mut config = valid_config();
        config.object_store = Config::parse_yaml(&yaml)
            .expect("parse read limit")
            .object_store;
        match config.validate() {
            Err(ConfigError::Invalid {
                field: "objectStore.maxConcurrentVersionReads",
                message,
            }) => assert!(message.starts_with(expected_message), "{message}"),
            other => panic!("expected an invalid objectStore.maxConcurrentVersionReads: {other:?}"),
        }
    }
}

#[test]
fn max_concurrent_version_reads_accepts_a_versioned_hard_delete_store_with_s3_primary() {
    let mut config = valid_config();
    config.object_store = Config::parse_yaml(
        "objectStore:\n  provider: s3\n  bucket: dex-test\n  maxConcurrentVersionReads: 4\n  hardDeleteStore:\n    provider: tencentCOS\n    endpoint: https://cos.ap-guangzhou.myqcloud.com\n    region: ap-guangzhou\n    bucket: hard-delete\n",
    )
    .expect("parse config with a Tencent COS hardDeleteStore")
    .object_store;
    config
        .validate()
        .expect("the hardDeleteStore keeps versions");
    let versioned_config = config
        .object_store
        .versioned_store_config_for(ObjectStoreProvider::TencentCos);
    assert_eq!(
        versioned_config.version_discovery,
        VersionDiscovery::HeadProbing
    );
    assert_eq!(versioned_config.max_concurrent_version_reads.get(), 4);
}

#[test]
fn aliyun_oss_provider_parses_and_requires_a_virtual_hosted_endpoint() {
    let parsed = Config::parse_yaml(
        "objectStore:\n  provider: aliyunOSS\n  endpoint: https://s3.oss-cn-hangzhou.aliyuncs.com\n  region: cn-hangzhou\n",
    )
    .expect("aliyunOSS parses");
    assert_eq!(parsed.object_store.provider, ObjectStoreProvider::AliyunOss);
    assert!(Config::parse_yaml("objectStore:\n  provider: aliyunOss\n").is_err());

    let aliyun_oss = || {
        let mut configuration = valid_config();
        configuration.object_store.provider = ObjectStoreProvider::AliyunOss;
        configuration.object_store.endpoint = "https://s3.oss-cn-hangzhou.aliyuncs.com".to_owned();
        configuration.object_store.region = "cn-hangzhou".to_owned();
        configuration
    };
    aliyun_oss()
        .validate()
        .expect("a virtual-hosted endpoint is valid");
    let cases: [InvalidConfigCase; 4] = [
        ("objectStore.endpoint", |config| {
            config.object_store.endpoint.clear()
        }),
        ("objectStore.forcePathStyle", |config| {
            config.object_store.force_path_style = true
        }),
        ("objectStore.hardDeleteStore.endpoint", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                ..ObjectStoreLocationConfig::default()
            })
        }),
        ("objectStore.hardDeleteStore.forcePathStyle", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                endpoint: "https://s3.oss-cn-hangzhou.aliyuncs.com".to_owned(),
                force_path_style: true,
                ..ObjectStoreLocationConfig::default()
            })
        }),
    ];
    for (expected_field, mutate) in cases {
        let mut configuration = aliyun_oss();
        mutate(&mut configuration);
        let error = configuration
            .validate()
            .expect_err("the aliyunOSS configuration is invalid");
        assert!(
            matches!(error, ConfigError::Invalid { field, .. } if field == expected_field),
            "{expected_field}: {error:?}"
        );
    }
}

#[test]
fn dev_rejects_azure_blob_and_google_cloud_storage() {
    for provider in ["azureBlob", "googleCloudStorage"] {
        let temporary = tempfile::tempdir().expect("test directory");
        let yaml_path = temporary.path().join("config.yaml");
        fs::write(
            &yaml_path,
            format!("objectStore:\n  provider: {provider}\n"),
        )
        .expect("write test config");
        let error = Config::load_dev(&DevCommandOptions {
            data_dir: temporary.path().join("data"),
            listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
            log_dir: None,
            config: Some(yaml_path),
            attribute_store_config: None,
            durability: None,
            application_s3_listen: None,
            application_s3_bucket: None,
        })
        .expect_err("dev must reject a cloud-native provider");
        let ConfigError::Invalid { field, message } = error else {
            panic!("dev must name the provider field for {provider}");
        };
        assert_eq!(field, "objectStore.provider");
        assert!(message.contains("serve mode"), "{message}");
    }
}

#[test]
fn dev_rejects_the_aliyun_oss_provider_by_its_name() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("config.yaml");
    fs::write(&yaml_path, "objectStore:\n  provider: aliyunOSS\n").expect("write test config");
    let error = Config::load_dev(&DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config: Some(yaml_path),
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("dev must reject aliyunOSS");
    assert!(
        matches!(
            &error,
            ConfigError::Invalid { field: "objectStore.provider", message }
                if message.starts_with("aliyunOSS requires serve mode")
        ),
        "{error:?}"
    );
}

#[test]
fn flow_definition_key_budget_counts_the_aliyun_oss_version_suffix() {
    let key_overhead = |provider, prefix: &str| {
        let mut configuration = valid_config();
        configuration.object_store.provider = provider;
        configuration.object_store.prefix = prefix.to_owned();
        ComponentConfigs::from_config(&configuration, false)
            .expect("component config")
            .flow_definitions
            .object_key_prefix_bytes
    };
    assert_eq!(key_overhead(ObjectStoreProvider::S3, ""), 0);
    assert_eq!(key_overhead(ObjectStoreProvider::S3, "cluster-a"), 10);
    assert_eq!(key_overhead(ObjectStoreProvider::Db9, "cluster-a"), 10);
    let version_suffix = dexzd_object_store::VERSION_OBJECT_KEY_SUFFIX_BYTES;
    assert_eq!(version_suffix, 23);
    assert_eq!(
        key_overhead(ObjectStoreProvider::AliyunOss, ""),
        version_suffix + 1
    );
    assert_eq!(
        key_overhead(ObjectStoreProvider::AliyunOss, "cluster-a"),
        10 + version_suffix + 1
    );
}

/// A valid tencentCOS configuration with a virtual-hosted endpoint.
fn tencent_cos_config() -> Config {
    let mut configuration = valid_config();
    configuration.object_store.provider = ObjectStoreProvider::TencentCos;
    configuration.object_store.endpoint = "https://cos.ap-guangzhou.myqcloud.com".to_owned();
    configuration.object_store.region = "ap-guangzhou".to_owned();
    configuration
}

#[test]
fn tencent_cos_provider_parses_and_requires_a_virtual_hosted_endpoint() {
    let parsed = Config::parse_yaml(
        "objectStore:\n  provider: tencentCOS\n  endpoint: https://cos.ap-guangzhou.myqcloud.com\n  region: ap-guangzhou\n",
    )
    .expect("tencentCOS parses");
    assert_eq!(
        parsed.object_store.provider,
        ObjectStoreProvider::TencentCos
    );
    assert_eq!(ObjectStoreProvider::TencentCos.yaml_name(), "tencentCOS");
    assert!(Config::parse_yaml("objectStore:\n  provider: tencentCos\n").is_err());
    tencent_cos_config()
        .validate()
        .expect("a virtual-hosted endpoint is valid");
    let cases: [InvalidConfigCase; 4] = [
        ("objectStore.endpoint", |config| {
            config.object_store.endpoint.clear()
        }),
        ("objectStore.forcePathStyle", |config| {
            config.object_store.force_path_style = true
        }),
        ("objectStore.hardDeleteStore.endpoint", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                ..ObjectStoreLocationConfig::default()
            })
        }),
        ("objectStore.hardDeleteStore.forcePathStyle", |config| {
            config.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
                bucket: "hard-delete".to_owned(),
                endpoint: "https://cos.ap-guangzhou.myqcloud.com".to_owned(),
                force_path_style: true,
                ..ObjectStoreLocationConfig::default()
            })
        }),
    ];
    for (expected_field, mutate) in cases {
        let mut configuration = tencent_cos_config();
        mutate(&mut configuration);
        let error = configuration
            .validate()
            .expect_err("the tencentCOS configuration is invalid");
        assert!(
            matches!(&error, ConfigError::Invalid { field, message }
                if *field == expected_field && message.contains("tencentCOS")),
            "{expected_field}: {error:?}"
        );
    }
}

#[test]
fn hard_delete_store_defaults_to_the_primary_create_only_provider() {
    let location = ObjectStoreLocationConfig::default();
    for (primary, expected) in [
        (
            ObjectStoreProvider::TencentCos,
            ObjectStoreProvider::TencentCos,
        ),
        (
            ObjectStoreProvider::AliyunOss,
            ObjectStoreProvider::AliyunOss,
        ),
        (ObjectStoreProvider::S3, ObjectStoreProvider::S3),
        (ObjectStoreProvider::AzureBlob, ObjectStoreProvider::S3),
    ] {
        assert_eq!(
            location.effective_provider(primary),
            expected,
            "{primary:?}"
        );
    }
    let parsed = Config::parse_yaml(
        "objectStore:\n  hardDeleteStore:\n    provider: tencentCOS\n    endpoint: https://cos.ap-guangzhou.myqcloud.com\n    bucket: hard-delete\n",
    )
    .expect("a tencentCOS hard-delete store parses");
    assert_eq!(
        parsed
            .object_store
            .hard_delete_store
            .expect("the hard-delete store is set")
            .effective_provider(ObjectStoreProvider::S3),
        ObjectStoreProvider::TencentCos
    );
}

#[test]
fn tencent_cos_limits_the_write_buffer_to_one_gibibyte() {
    const GIBIBYTE: u64 = 1024 * 1024 * 1024;
    let with_write_buffer = |provider, write_buffer_bytes| {
        let mut configuration = match provider {
            ObjectStoreProvider::TencentCos => tencent_cos_config(),
            _ => valid_config(),
        };
        configuration.local_storage.max_wal_bytes = 4 * GIBIBYTE;
        configuration.local_storage.write_buffer_bytes = write_buffer_bytes;
        configuration.validate()
    };
    with_write_buffer(ObjectStoreProvider::TencentCos, GIBIBYTE)
        .expect("1 GiB is the largest tencentCOS write buffer");
    let error = with_write_buffer(ObjectStoreProvider::TencentCos, GIBIBYTE + 1)
        .expect_err("a larger tencentCOS write buffer is rejected");
    assert!(
        matches!(&error, ConfigError::Invalid { field: "localStorage.writeBufferBytes", message }
            if message.contains("5 GiB")),
        "{error:?}"
    );
    with_write_buffer(ObjectStoreProvider::S3, GIBIBYTE + 1)
        .expect("s3 keeps the write buffer limit of maxWalBytes");
}

#[test]
fn only_tencent_cos_snapshots_skip_empty_write_ahead_logs() {
    for (configuration, should_skip) in [(tencent_cos_config(), true), (valid_config(), false)] {
        let components =
            ComponentConfigs::from_config(&configuration, false).expect("component config");
        assert_eq!(
            components
                .engine_node
                .snapshots
                .should_skip_empty_write_ahead_log_files,
            should_skip
        );
    }
}

#[test]
fn only_tencent_cos_reads_past_an_eventually_consistent_listing() {
    let mut aliyun_oss = valid_config();
    aliyun_oss.object_store.provider = ObjectStoreProvider::AliyunOss;
    let mut tencent_cos = tencent_cos_config();
    tencent_cos.commit.max_in_flight = 4;
    for (configuration, expected, expected_tail_probe_misses) in [
        (tencent_cos, ListingConsistency::Eventual, 32),
        (valid_config(), ListingConsistency::Strong, 4),
        (aliyun_oss, ListingConsistency::Strong, 4),
    ] {
        let components =
            ComponentConfigs::from_config(&configuration, false).expect("component config");
        let engine_node = &components.engine_node;
        assert_eq!(engine_node.snapshots.listing_consistency, expected);
        let read_ahead = engine_node.recovery.log_read_ahead;
        assert_eq!(read_ahead.listing_consistency, expected);
        // A writer before a restart or retuning may have used up to the tencentCOS limit.
        assert_eq!(read_ahead.tail_probe_misses, expected_tail_probe_misses);
    }
}

#[test]
fn hard_delete_purges_follow_the_listing_consistency_of_the_hard_delete_store() {
    let with_hard_delete_store = |configuration: Config, provider| {
        let mut configuration = configuration;
        configuration.object_store.hard_delete_store = Some(ObjectStoreLocationConfig {
            provider,
            bucket: "hard-delete".to_owned(),
            endpoint: "https://cos.ap-guangzhou.myqcloud.com".to_owned(),
            region: "ap-guangzhou".to_owned(),
            ..ObjectStoreLocationConfig::default()
        });
        configuration
    };
    for (configuration, expected) in [
        (tencent_cos_config(), ListingConsistency::Eventual),
        (valid_config(), ListingConsistency::Strong),
        (
            with_hard_delete_store(valid_config(), Some(ObjectStoreProvider::TencentCos)),
            ListingConsistency::Eventual,
        ),
        (
            with_hard_delete_store(tencent_cos_config(), Some(ObjectStoreProvider::S3)),
            ListingConsistency::Strong,
        ),
        (
            with_hard_delete_store(tencent_cos_config(), None),
            ListingConsistency::Eventual,
        ),
    ] {
        let components =
            ComponentConfigs::from_config(&configuration, false).expect("component config");
        assert_eq!(
            components.hard_delete_prefix_listing.listing_consistency,
            expected
        );
    }
}

#[test]
fn tencent_cos_limits_commit_max_in_flight_to_thirty_two() {
    let with_max_in_flight = |configuration: Config, max_in_flight| {
        let mut configuration = configuration;
        configuration.commit.max_in_flight = max_in_flight;
        configuration.validate()
    };
    with_max_in_flight(tencent_cos_config(), 32)
        .expect("32 is the largest tencentCOS commit.maxInFlight");
    let error = with_max_in_flight(tencent_cos_config(), 33)
        .expect_err("a larger tencentCOS commit.maxInFlight is rejected");
    assert!(
        matches!(&error, ConfigError::Invalid { field: "commit.maxInFlight", message }
            if message.contains("listing")),
        "{error:?}"
    );
    with_max_in_flight(valid_config(), 33).expect("s3 keeps its commit.maxInFlight range");
    let mut aliyun_oss = valid_config();
    aliyun_oss.object_store.provider = ObjectStoreProvider::AliyunOss;
    aliyun_oss.object_store.endpoint = "https://s3.oss-cn-hangzhou.aliyuncs.com".to_owned();
    aliyun_oss.object_store.region = "cn-hangzhou".to_owned();
    with_max_in_flight(aliyun_oss, 33).expect("aliyunOSS keeps its commit.maxInFlight range");
}

#[test]
fn dev_rejects_the_tencent_cos_provider_by_its_name() {
    let temporary = tempfile::tempdir().expect("test directory");
    let yaml_path = temporary.path().join("config.yaml");
    fs::write(&yaml_path, "objectStore:\n  provider: tencentCOS\n").expect("write test config");
    let error = Config::load_dev(&DevCommandOptions {
        data_dir: temporary.path().join("data"),
        listen: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8801))),
        log_dir: None,
        config: Some(yaml_path),
        attribute_store_config: None,
        durability: None,
        application_s3_listen: None,
        application_s3_bucket: None,
    })
    .expect_err("dev must reject tencentCOS");
    assert!(
        matches!(
            &error,
            ConfigError::Invalid { field: "objectStore.provider", message }
                if message.starts_with("tencentCOS requires serve mode")
        ),
        "{error:?}"
    );
}

#[test]
fn flow_definition_key_budget_counts_the_tencent_cos_version_suffix_and_key_limit() {
    let mut configuration = tencent_cos_config();
    configuration.object_store.prefix = "cluster-a".to_owned();
    let overhead = ComponentConfigs::from_config(&configuration, false)
        .expect("component config")
        .flow_definitions
        .object_key_prefix_bytes;
    assert_eq!(
        overhead,
        10 + dexzd_object_store::VERSION_OBJECT_KEY_SUFFIX_BYTES + (1024 - 850)
    );
}
