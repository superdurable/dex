// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::collections::HashSet;
use std::time::Duration;

use dexzd_protocol::dex::{
    self, ActionPermissionMappings, ActiveStepSearchMode, AttributeWrite,
    ExecuteMethodFailurePolicy, FlowConfig, FlowTimeoutHandlerOptions, FlowTimeoutPolicy,
    StepDurability, StepOptions, Value, WorkerTarget, value,
};

use dexzd_protocol::history_window::is_unlimited_history_window_events;
use dexzd_protocol::task_queue_names::{overridden_task_queue, target_task_queue_name_error};

use crate::keyword_index::{KeywordValueLimit, validate_indexed_keyword};

/// Identifies how the caller handles a validation failure.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ValidationCategory {
    /// A client supplied an invalid request; the API returns INVALID_ARGUMENT.
    InvalidArgument,
    /// A Worker supplied an invalid response; the attempt may be retried.
    RetryableWorkerResponse,
}

/// Carries a rejected field, its reason, and the caller's error category.
#[derive(Debug, thiserror::Error, Eq, PartialEq)]
#[error("{message}")]
pub struct ValidationError {
    /// Proto-style path to the field or collection that failed validation.
    pub field_path: String,
    /// Human-readable error matching the Go Server's meaning.
    pub message: String,
    /// Error handling category for the API or engine.
    pub category: ValidationCategory,
    /// Dex error sub-status attached by ingress handlers.
    pub sub_status: dex::ErrorSubStatus,
    /// Whether a Worker's SubFlow condition asked to start a child Flow with invalid parameters.
    ///
    /// False for every other rejection, including inherited FlowConfig values that the server's
    /// current limits or Attribute Stores no longer accept.
    pub is_invalid_sub_flow_start: bool,
}

/// Supplies limits and server capabilities used by pure validators.
#[derive(Clone, Debug)]
pub struct ValidationConfig {
    /// Maximum UTF-8 byte length of an application Flow ID; defaults to 1000.
    pub maximum_flow_id_bytes: usize,
    /// Minimum positive Step heartbeat timeout; defaults to 10 seconds, matching the Go Server.
    pub minimum_step_heartbeat_timeout: Duration,
    /// Default Flow configuration applied before a StartFlow override.
    pub default_flow_config: FlowConfig,
    /// Configured Attribute Store names available to Flows.
    /// Defaults to an empty set.
    pub attribute_store_names: HashSet<String>,
    /// Whether hard-delete Attribute writes have blob storage.
    /// Defaults to false.
    pub has_blob_store: bool,
    /// Optional indexed Keyword byte limit; defaults to None (unlimited).
    pub keyword_value_limit: Option<KeywordValueLimit>,
    /// Largest accepted FlowConfig.history_window_events; defaults to 1000000000 events.
    ///
    /// The server sets it from `history.maxWindowEvents`. Zero sets no limit. An unlimited
    /// window, 0 or its recorded value 2147483647, is accepted under any limit.
    pub max_history_window_events: u32,
}

impl Default for ValidationConfig {
    fn default() -> Self {
        Self {
            maximum_flow_id_bytes: 1000,
            minimum_step_heartbeat_timeout: Duration::from_secs(10),
            default_flow_config: FlowConfig {
                active_step_search_mode: Some(ActiveStepSearchMode::Disabled as i32),
                step_durability: Some(StepDurability::Sync as i32),
                ..FlowConfig::default()
            },
            attribute_store_names: HashSet::new(),
            has_blob_store: false,
            keyword_value_limit: None,
            max_history_window_events: 1_000_000_000,
        }
    }
}

impl ValidationError {
    /// Prefixes the message with the context the Go Server adds, keeping the field path.
    pub(crate) fn with_message_context(mut self, context: &str) -> Self {
        self.message = format!("{context}: {}", self.message);
        self
    }

    /// Marks the rejection as an invalid SubFlow start request from the Worker.
    pub(crate) fn into_invalid_sub_flow_start(mut self) -> Self {
        self.is_invalid_sub_flow_start = true;
        self
    }
}

pub(crate) fn invalid(path: impl Into<String>, message: impl Into<String>) -> ValidationError {
    ValidationError {
        field_path: path.into(),
        message: message.into(),
        category: ValidationCategory::InvalidArgument,
        sub_status: dex::ErrorSubStatus::Uncategorized,
        is_invalid_sub_flow_start: false,
    }
}

/// Quotes a Worker string using Go's `strconv.Quote` escape spelling.
pub fn quote_go_string(value: &str) -> String {
    let mut quoted = String::from("\"");
    for character in value.chars() {
        match character {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\x07' => quoted.push_str("\\a"),
            '\x08' => quoted.push_str("\\b"),
            '\x0c' => quoted.push_str("\\f"),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            '\x0b' => quoted.push_str("\\v"),
            // A leading "a" keeps escape_debug from escaping printable combining marks.
            _ if character.is_control()
                || format!("a{character}")
                    .escape_debug()
                    .to_string()
                    .contains("\\u{") =>
            {
                let codepoint = character as u32;
                if codepoint <= 0x7f {
                    quoted.push_str(&format!("\\x{codepoint:02x}"));
                } else if codepoint <= 0xffff {
                    quoted.push_str(&format!("\\u{codepoint:04x}"));
                } else {
                    quoted.push_str(&format!("\\U{codepoint:08x}"));
                }
            }
            _ => quoted.push(character),
        }
    }
    quoted.push('"');
    quoted
}

fn unsupported(path: impl Into<String>, feature: &str) -> ValidationError {
    invalid(path, format!("server-zd does not support {feature}"))
}

pub(crate) fn validate_identifier(
    path: &str,
    name: &str,
    value: &str,
) -> Result<(), ValidationError> {
    for character in ['/', '$', ':'] {
        if value.contains(character) {
            return Err(invalid(
                path,
                format!("{name} contains reserved character \"{character}\""),
            ));
        }
    }
    Ok(())
}

pub(crate) fn validate_blob_value(
    path: &str,
    value: Option<&Value>,
) -> Result<(), ValidationError> {
    if matches!(
        value.and_then(|value| value.kind.as_ref()),
        Some(value::Kind::InternalBlobIdForStringValue(_))
            | Some(value::Kind::InternalBlobIdForObjValue(_))
    ) {
        return Err(invalid(
            path,
            "worker response must not contain internal_blob_id arms",
        ));
    }
    Ok(())
}

pub(crate) fn validate_attribute_writes(
    path: &str,
    writes: &[AttributeWrite],
    config: &ValidationConfig,
    is_runtime: bool,
) -> Result<(), ValidationError> {
    let mut seen = HashSet::new();
    for (index, write) in writes.iter().enumerate() {
        let item_path = format!("{path}[{index}]");
        if write.key.is_empty()
            || write
                .value
                .as_ref()
                .is_none_or(|value| value.kind.is_none())
        {
            return Err(invalid(item_path, format!("attribute {index} is invalid")));
        }
        if !seen.insert(&write.key) {
            return Err(invalid(item_path, "attribute keys must be unique"));
        }
        validate_blob_value(&format!("{item_path}.value"), write.value.as_ref())?;
        if is_runtime
            && (write.key == "DexWorkQueuePermissions"
                || write
                    .index_config
                    .as_ref()
                    .is_some_and(|index| index.index_key == "DexWorkQueuePermissions"))
        {
            return Err(invalid(
                item_path.clone(),
                "DexWorkQueuePermissions is managed by the Server",
            ));
        }
        validate_hard_delete_write(&item_path, write, config, false)?;
        validate_indexed_keyword(&item_path, write, config)?;
    }
    Ok(())
}

pub(crate) fn validate_hard_delete_write(
    path: &str,
    write: &AttributeWrite,
    config: &ValidationConfig,
    should_allow_missing_value: bool,
) -> Result<(), ValidationError> {
    if !write.is_hard_delete_on_null {
        return Ok(());
    }
    match write.value.as_ref().and_then(|value| value.kind.as_ref()) {
        None if should_allow_missing_value && write.value.is_none() => {}
        Some(
            value::Kind::NullValue(_) | value::Kind::StringValue(_) | value::Kind::ObjValue(_),
        ) => {}
        None => {
            return Err(invalid(
                path,
                format!(
                    "hard-delete attribute {} has an empty value; use null to delete it",
                    quote_go_string(&write.key)
                ),
            ));
        }
        Some(_) => {
            return Err(invalid(
                path,
                format!(
                    "hard-delete attribute {} must be a string, an object, or null",
                    quote_go_string(&write.key)
                ),
            ));
        }
    }
    if write
        .index_config
        .as_ref()
        .is_some_and(|index| index.enable)
    {
        return Err(invalid(
            path,
            format!(
                "hard-delete attribute {} must not be indexed",
                quote_go_string(&write.key)
            ),
        ));
    }
    if write.sync_config.as_ref().is_some_and(|sync| sync.enabled) {
        return Err(invalid(
            path,
            format!(
                "hard-delete attribute {} must not sync to an Attribute Store",
                quote_go_string(&write.key)
            ),
        ));
    }
    if !config.has_blob_store {
        return Err(invalid(
            path,
            "hard-delete Attributes require an enabled blob store",
        ));
    }
    Ok(())
}

pub(crate) fn validate_action_permissions(
    path: &str,
    mappings: Option<&ActionPermissionMappings>,
) -> Result<(), ValidationError> {
    let Some(mappings) = mappings else {
        return Ok(());
    };
    for (index, mapping) in mappings.mappings.iter().enumerate() {
        let item_path = format!("{path}.mappings[{index}]");
        if mapping.attribute_key.is_empty() {
            return Err(invalid(
                item_path,
                format!("Action permission mapping {index} has an empty Attribute key"),
            ));
        }
        if mapping.attribute_key == "DexWorkQueuePermissions" {
            return Err(invalid(
                item_path,
                format!(
                    "Action permission mapping {index} uses server-managed Attribute DexWorkQueuePermissions"
                ),
            ));
        }
        let permission = &mapping.required_permission;
        let segments: Vec<_> = permission.split(['.', '-']).collect();
        let is_valid = segments.iter().enumerate().all(|(segment_index, segment)| {
            let mut characters = segment.chars();
            characters.next().is_some_and(|character| {
                character.is_ascii_lowercase() || (segment_index > 0 && character.is_ascii_digit())
            }) && characters
                .all(|character| character.is_ascii_lowercase() || character.is_ascii_digit())
        });
        if !is_valid {
            return Err(invalid(
                item_path,
                format!(
                    "Action permission mapping {index} has invalid permission {}",
                    quote_go_string(permission)
                ),
            ));
        }
        if mapping.equal_values.is_empty() {
            return Err(invalid(
                item_path,
                format!("Action permission mapping {index} has no equal values"),
            ));
        }
        for (value_index, value) in mapping.equal_values.iter().enumerate() {
            if !matches!(
                value.kind.as_ref(),
                Some(value::Kind::StringValue(_))
                    | Some(value::Kind::IntValue(_))
                    | Some(value::Kind::BoolValue(_))
            ) && !matches!(value.kind.as_ref(), Some(value::Kind::DoubleValue(number)) if number.is_finite())
            {
                return Err(invalid(
                    format!("{item_path}.equal_values[{value_index}]"),
                    format!(
                        "Action permission mapping {index} equal value {value_index} is not a finite scalar"
                    ),
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_flow_timeout_policy(
    path: &str,
    timeout_seconds: i32,
    policy: i32,
) -> Result<i32, ValidationError> {
    if timeout_seconds < 0 {
        return Err(invalid(path, "flow timeout must be non-negative"));
    }
    if timeout_seconds == 0 {
        if policy != FlowTimeoutPolicy::Unspecified as i32 {
            return Err(invalid(
                path,
                "flow timeout policy requires a positive timeout",
            ));
        }
        return Ok(FlowTimeoutPolicy::Unspecified as i32);
    }
    match FlowTimeoutPolicy::try_from(policy) {
        Ok(FlowTimeoutPolicy::Unspecified) => Ok(FlowTimeoutPolicy::Fail as i32),
        Ok(_) => Ok(policy),
        Err(_) => Err(invalid(path, "unknown flow timeout policy")),
    }
}

pub(crate) fn validate_timeout_handler(
    path: &str,
    timeout_seconds: i32,
    policy: i32,
    options: Option<&FlowTimeoutHandlerOptions>,
    config: &ValidationConfig,
) -> Result<(), ValidationError> {
    let Some(options) = options else {
        return Ok(());
    };
    if timeout_seconds <= 0 || policy != FlowTimeoutPolicy::Handler as i32 {
        return Err(invalid(
            path,
            "Flow timeout handler options require the Handler policy and a positive timeout",
        ));
    }
    if options.method_timeout_seconds < 0 {
        return Err(invalid(
            format!("{path}.method_timeout_seconds"),
            "Flow timeout handler method timeout must be non-negative",
        ));
    }
    let mapped = StepOptions {
        execute_timeout_seconds: options.method_timeout_seconds,
        execute_retry_policy: options.retry_policy,
        execute_failure_proceed_step_type: options.failure_proceed_step_type.clone(),
        execute_failure_proceed_step_options: options
            .failure_proceed_step_options
            .clone()
            .map(Box::new),
        execute_failure_policy: options.failure_policy,
        heartbeat_timeout_seconds: options.heartbeat_timeout_seconds,
        execute_durability_override: options.durability_override,
        execute_lock_attribute_keys: options.lock_attribute_keys.clone(),
        execute_load_attribute_map_instances: options.load_attribute_map_instances.clone(),
        execute_load_channel_names: options.load_channel_names.clone(),
        execute_load_channel_map_instances: options.load_channel_map_instances.clone(),
        ..StepOptions::default()
    };
    validate_step_options(path, Some(&mapped), config)
        .map_err(|error| error.with_message_context("Flow timeout handler options"))?;
    // The same order as the Go Server: an unknown policy fails before its failure target.
    match ExecuteMethodFailurePolicy::try_from(options.failure_policy) {
        Ok(
            ExecuteMethodFailurePolicy::Unspecified
            | ExecuteMethodFailurePolicy::FailFlowOnExecuteMethodFailure,
        ) if !options.failure_proceed_step_type.is_empty()
            || options.failure_proceed_step_options.is_some() =>
        {
            Err(invalid(
                format!("{path}.failure_proceed_step_type"),
                "Flow timeout handler failure target requires the proceed policy",
            ))
        }
        Ok(ExecuteMethodFailurePolicy::ProceedToConfiguredStep)
            if options.failure_proceed_step_type.is_empty() =>
        {
            Err(invalid(
                format!("{path}.failure_proceed_step_type"),
                "Flow timeout handler proceed policy requires a failure target",
            ))
        }
        Ok(_) => Ok(()),
        Err(_) => Err(invalid(
            format!("{path}.failure_policy"),
            "unknown Flow timeout handler failure policy",
        )),
    }
}

pub(crate) fn validate_step_options(
    path: &str,
    options: Option<&StepOptions>,
    config: &ValidationConfig,
) -> Result<(), ValidationError> {
    let mut current = options;
    let mut current_path = path.to_owned();
    while let Some(options) = current {
        validate_identifier(
            &format!("{current_path}.execute_failure_proceed_step_type"),
            "step type",
            &options.execute_failure_proceed_step_type,
        )?;
        let heartbeat = options.heartbeat_timeout_seconds;
        if heartbeat < 0
            || (heartbeat > 0
                && Duration::from_secs(heartbeat as u64) < config.minimum_step_heartbeat_timeout)
        {
            return Err(invalid(
                format!("{current_path}.heartbeat_timeout_seconds"),
                format!(
                    "heartbeat timeout must be zero or at least {}",
                    format_go_duration(config.minimum_step_heartbeat_timeout)
                ),
            ));
        }
        validate_state_selections(
            &format!("{current_path}.wait_for"),
            &options.wait_for_load_attribute_map_instances,
            &options.wait_for_load_channel_names,
            &options.wait_for_load_channel_map_instances,
            "WaitFor",
        )?;
        validate_state_selections(
            &format!("{current_path}.execute"),
            &options.execute_load_attribute_map_instances,
            &options.execute_load_channel_names,
            &options.execute_load_channel_map_instances,
            "Execute",
        )?;
        current = options.execute_failure_proceed_step_options.as_deref();
        current_path.push_str(".execute_failure_proceed_step_options");
    }
    Ok(())
}

/// Formats `duration` like Go's `time.Duration.String`, for example `10s` or `1m30s`.
fn format_go_duration(duration: Duration) -> String {
    if duration.is_zero() {
        return "0s".to_owned();
    }
    if duration < Duration::from_secs(1) {
        // Below one second, Rust's Debug units and digits match Go's.
        return format!("{duration:?}");
    }
    let fraction = match duration.subsec_nanos() {
        0 => String::new(),
        nanos => format!(".{}", format!("{nanos:09}").trim_end_matches('0')),
    };
    let total_seconds = duration.as_secs();
    match (
        total_seconds / 3600,
        total_seconds / 60 % 60,
        total_seconds % 60,
    ) {
        (0, 0, seconds) => format!("{seconds}{fraction}s"),
        (0, minutes, seconds) => format!("{minutes}m{seconds}{fraction}s"),
        (hours, minutes, seconds) => format!("{hours}h{minutes}m{seconds}{fraction}s"),
    }
}

pub(crate) fn validate_state_selections(
    path: &str,
    maps: &[String],
    channels: &[String],
    channel_maps: &[String],
    prefix: &str,
) -> Result<(), ValidationError> {
    for (kind, values, is_map) in [
        ("AttributeMap", maps, true),
        ("Channel", channels, false),
        ("ChannelMap", channel_maps, true),
    ] {
        let mut seen = HashSet::new();
        for (index, value) in values.iter().enumerate() {
            let item_path = format!("{path}.{kind}[{index}]");
            let message = if value.trim().is_empty() {
                Some(if is_map {
                    format!("state load {kind} instance is empty")
                } else {
                    format!("state load {kind} name is empty")
                })
            } else if is_map
                && (value.find('/').is_none_or(|position| position == 0)
                    || value.matches('/').count() != 1)
            {
                Some(format!(
                    "state load {kind} instance {} must contain one '/' after the definition name",
                    quote_go_string(value)
                ))
            } else if !is_map && value.contains('/') {
                Some(format!(
                    "state load {kind} name {} contains '/'",
                    quote_go_string(value)
                ))
            } else if !seen.insert(value) {
                Some(format!(
                    "state load {kind} {} {} is duplicated",
                    if is_map { "instance" } else { "name" },
                    quote_go_string(value)
                ))
            } else {
                None
            };
            if let Some(message) = message {
                let message = if prefix.is_empty() {
                    message
                } else {
                    format!("{prefix} {message}")
                };
                return Err(invalid(item_path, message));
            }
        }
    }
    Ok(())
}

/// A FlowConfig field that `validate_flow_config_fields` rejected.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum FlowConfigField {
    HistoryWindowEvents,
    StepDurability,
    ActiveStepSearchMode,
    WorkerTarget,
    AttributeStoreNames,
}

impl FlowConfigField {
    /// Returns whether `override_config` sets this field, so the merged value comes from the
    /// override rather than from the configuration it overrides.
    pub(crate) fn is_set_by(self, override_config: &FlowConfig) -> bool {
        match self {
            Self::HistoryWindowEvents => override_config.history_window_events.is_some(),
            Self::StepDurability => override_config.step_durability.is_some(),
            Self::ActiveStepSearchMode => override_config.active_step_search_mode.is_some(),
            Self::WorkerTarget => override_config.worker_target.is_some(),
            Self::AttributeStoreNames => override_config.attribute_store_names.is_some(),
        }
    }
}

pub(crate) fn validate_flow_config(
    path: &str,
    flow_config: &FlowConfig,
    config: &ValidationConfig,
    should_require_target: bool,
) -> Result<(), ValidationError> {
    validate_flow_config_fields(path, flow_config, config, should_require_target)
        .map_err(|(_, error)| error)
}

/// Validates `flow_config` like `validate_flow_config`.
///
/// Returns the rejected field with its error, so a caller can tell where the value came from.
pub(crate) fn validate_flow_config_fields(
    path: &str,
    flow_config: &FlowConfig,
    config: &ValidationConfig,
    should_require_target: bool,
) -> Result<(), (FlowConfigField, ValidationError)> {
    if let Some(window_events) = flow_config.history_window_events {
        validate_history_window_events(path, window_events, config.max_history_window_events)
            .map_err(|error| (FlowConfigField::HistoryWindowEvents, error))?;
    }
    if flow_config
        .step_durability
        .is_some_and(|value| StepDurability::try_from(value).is_err())
    {
        return Err((
            FlowConfigField::StepDurability,
            invalid(
                format!("{path}.step_durability"),
                format!(
                    "unknown step_durability enum value {}",
                    flow_config.step_durability.unwrap_or_default()
                ),
            ),
        ));
    }
    if flow_config
        .active_step_search_mode
        .is_some_and(|value| ActiveStepSearchMode::try_from(value).is_err())
    {
        return Err((
            FlowConfigField::ActiveStepSearchMode,
            invalid(
                format!("{path}.active_step_search_mode"),
                format!(
                    "unknown active_step_search_mode enum value {}",
                    flow_config.active_step_search_mode.unwrap_or_default()
                ),
            ),
        ));
    }
    if should_require_target || flow_config.worker_target.is_some() {
        validate_pull_worker_target(
            &format!("{path}.worker_target"),
            flow_config.worker_target.as_ref(),
        )
        .map_err(|error| (FlowConfigField::WorkerTarget, error))?;
    }
    if let Some(stores) = &flow_config.attribute_store_names {
        validate_attribute_store_names(path, &stores.names, config)
            .map_err(|error| (FlowConfigField::AttributeStoreNames, error))?;
    }
    Ok(())
}

fn validate_attribute_store_names(
    path: &str,
    names: &[String],
    config: &ValidationConfig,
) -> Result<(), ValidationError> {
    let mut seen = HashSet::new();
    for (index, name) in names.iter().enumerate() {
        let item_path = format!("{path}.attribute_store_names.names[{index}]");
        if name.is_empty() {
            return Err(invalid(item_path, "Attribute Store name must not be empty"));
        }
        if !seen.insert(name) {
            return Err(invalid(
                item_path,
                format!("duplicate Attribute Store {}", quote_go_string(name)),
            ));
        }
        if !config.attribute_store_names.contains(name) {
            return Err(invalid(
                item_path,
                format!("unknown Attribute Store {}", quote_go_string(name)),
            ));
        }
    }
    Ok(())
}

/// Accepts an unlimited window under any maximum; a nonzero maximum limits only finite windows.
fn validate_history_window_events(
    path: &str,
    window_events: i32,
    max_window_events: u32,
) -> Result<(), ValidationError> {
    if is_unlimited_history_window_events(window_events) {
        return Ok(());
    }
    let is_within_max = window_events > 0
        && (max_window_events == 0 || window_events.unsigned_abs() <= max_window_events);
    if is_within_max {
        return Ok(());
    }
    let message = if window_events < 0 {
        format!("history_window_events must not be negative, got {window_events}")
    } else {
        format!(
            "a finite history_window_events must be at most {max_window_events}, got \
             {window_events}; 0 or 2147483647 disables event-count pruning under any maximum"
        )
    };
    Err(invalid(format!("{path}.history_window_events"), message))
}

pub(crate) fn apply_flow_config_override(effective: &mut FlowConfig, override_config: &FlowConfig) {
    if override_config.active_step_search_mode.is_some() {
        effective.active_step_search_mode = override_config.active_step_search_mode;
    }
    if override_config.step_durability.is_some() {
        effective.step_durability = override_config.step_durability;
    }
    if let Some(target) = &override_config.worker_target {
        effective.worker_target = Some(overridden_worker_target(
            effective.worker_target.as_ref(),
            target,
        ));
    }
    if override_config.attribute_store_names.is_some() {
        effective
            .attribute_store_names
            .clone_from(&override_config.attribute_store_names);
    }
    if override_config.history_window_events.is_some() {
        effective.history_window_events = override_config.history_window_events;
    }
    // delete_expired_history_objects is accepted and ignored: expired history is always deleted.
    if override_config.offload_history.is_some() {
        effective.offload_history = override_config.offload_history;
    }
}

/// Returns `target` applied over `base`: an empty task queue keeps the base's, and
/// `dex.default` selects the default.
pub(crate) fn overridden_worker_target(
    base: Option<&WorkerTarget>,
    target: &WorkerTarget,
) -> WorkerTarget {
    let base_task_queue = base.map_or("", |base| base.task_queue.as_str());
    WorkerTarget {
        is_pull_mode: target.is_pull_mode,
        task_queue: overridden_task_queue(base_task_queue, &target.task_queue),
    }
}

pub(crate) fn validate_pull_worker_target(
    path: &str,
    target: Option<&WorkerTarget>,
) -> Result<(), ValidationError> {
    let Some(target) = target else {
        return Err(invalid(path, "worker_target is required"));
    };
    if !target.is_pull_mode {
        if !target.task_queue.is_empty() {
            return Err(invalid(
                format!("{path}.task_queue"),
                "task_queue requires is_pull_mode",
            ));
        }
        return Err(invalid(path, "worker_target is empty"));
    }
    if let Some(reason) = target_task_queue_name_error(&target.task_queue) {
        return Err(invalid(
            format!("{path}.task_queue"),
            format!(
                "invalid task_queue {}: {reason}",
                quote_go_string(&target.task_queue)
            ),
        ));
    }
    Ok(())
}

pub(crate) fn validate_start_options(
    path: &str,
    delay: i32,
    has_retry_policy: bool,
) -> Result<(), ValidationError> {
    if delay < 0 {
        return Err(invalid(
            format!("{path}.flow_start_delay_seconds"),
            "flow start delay must be non-negative",
        ));
    }
    if delay > 0 {
        return Err(unsupported(
            format!("{path}.flow_start_delay_seconds"),
            "flow_start_delay_seconds > 0",
        ));
    }
    if has_retry_policy {
        return Err(unsupported(
            format!("{path}.retry_policy"),
            "Flow retry_policy",
        ));
    }
    Ok(())
}

pub(crate) fn validate_kv_blob_values(
    path: &str,
    values: &[dex::Kv],
) -> Result<(), ValidationError> {
    for (index, value) in values.iter().enumerate() {
        validate_blob_value(&format!("{path}[{index}].value"), value.value.as_ref())?;
    }
    Ok(())
}
