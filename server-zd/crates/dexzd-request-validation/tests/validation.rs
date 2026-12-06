// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::time::Duration;

use dexzd_protocol::dex::{
    self, AttributeMatch, AttributeWrite, ChannelCondition, ChannelMessage, CloseDecision,
    ConditionCombination, FlowConfig, FlowStartOptions, FlowTimeoutHandlerOptions,
    GracefulCompletionCondition, InvokeExecuteMethodResponse, InvokeWaitForMethodResponse,
    InvokeWorkerRpcResponse, StepDecision, StepMovement, StepOptions, SubFlowCondition,
    SubFlowOptions, TimerCondition, Value, WaitingCondition, WorkerTarget, value,
};
use dexzd_request_validation::{
    ClientRequest, ValidationCategory, ValidationConfig, ValidationError, WorkerResponse,
    validate_client_request, validate_clone_fork_flow_config, validate_waiting_condition,
    validate_worker_response,
};

fn config() -> ValidationConfig {
    let mut config = ValidationConfig::default();
    config.default_flow_config.worker_target = Some(WorkerTarget {
        is_pull_mode: true,
        ..WorkerTarget::default()
    });
    config
}

fn start_request() -> dex::StartFlowRequest {
    dex::StartFlowRequest {
        flow_id: "flow-1".into(),
        flow_type: "ExampleFlow".into(),
        start_step_type: "StartStep".into(),
        request_id: "request-1".into(),
        ..dex::StartFlowRequest::default()
    }
}

fn scalar_string(value: &str) -> Value {
    Value {
        kind: Some(value::Kind::StringValue(value.into())),
    }
}

fn internal_blob() -> Value {
    Value {
        kind: Some(value::Kind::InternalBlobIdForStringValue(
            "server-id".into(),
        )),
    }
}

fn assert_invalid(result: Result<(), ValidationError>, expected: &str) {
    let error = result.expect_err("must reject invalid input");
    assert_eq!(error.category, ValidationCategory::InvalidArgument);
    assert!(
        error.message.contains(expected),
        "expected {expected:?}, got {error:?}"
    );
    assert!(!error.field_path.is_empty());
}

fn assert_worker_invalid(
    result: Result<(), ValidationError>,
    expected: &str,
    category: ValidationCategory,
) {
    let error = result.expect_err("must reject invalid Worker response");
    assert_eq!(error.category, category);
    assert!(
        error.message.contains(expected),
        "expected {expected:?}, got {error:?}"
    );
    assert!(!error.field_path.is_empty());
}

fn assert_waiting_invalid(result: Result<(), ValidationError>, expected: &str) {
    assert_worker_invalid(
        result,
        expected,
        ValidationCategory::RetryableWorkerResponse,
    );
}

#[test]
fn start_flow_ports_go_request_checks() {
    let config = config();
    assert!(validate_client_request(ClientRequest::StartFlow(&start_request()), &config).is_ok());

    let mut cases: Vec<(&str, dex::StartFlowRequest, &str)> = Vec::new();
    let mut request = start_request();
    request.flow_id.clear();
    cases.push(("flow ID", request, "flow ID and flow type are required"));
    let mut request = start_request();
    request.flow_type.clear();
    cases.push(("flow type", request, "flow ID and flow type are required"));
    let mut request = start_request();
    request.request_id.clear();
    cases.push(("request ID", request, "request ID is required"));
    let mut request = start_request();
    request.flow_timeout_seconds = -1;
    cases.push(("timeout", request, "flow timeout must be non-negative"));
    let mut request = start_request();
    request.flow_timeout_policy = 1;
    cases.push((
        "policy without timeout",
        request,
        "flow timeout policy requires a positive timeout",
    ));
    let mut request = start_request();
    request.flow_timeout_seconds = 1;
    request.flow_timeout_policy = 99;
    cases.push(("unknown policy", request, "unknown flow timeout policy"));
    let mut request = start_request();
    request.step_input = Some(internal_blob());
    cases.push(("blob input", request, "internal_blob_id"));
    let mut request = start_request();
    request.flow_id = "invalid/id".into();
    cases.push(("slash Flow ID", request, "reserved character"));
    let mut request = start_request();
    request.start_step_type = "invalid$step".into();
    cases.push(("dollar Step type", request, "reserved character"));
    let mut request = start_request();
    request.flow_id = "é".repeat(501);
    cases.push(("UTF-8 byte limit", request, "1000 bytes"));
    let mut request = start_request();
    request.step_options = Some(StepOptions {
        heartbeat_timeout_seconds: 9,
        ..StepOptions::default()
    });
    cases.push(("heartbeat minimum", request, "heartbeat timeout"));
    let mut request = start_request();
    request.step_options = Some(StepOptions {
        wait_for_load_channel_names: vec!["events".into(), "events".into()],
        ..StepOptions::default()
    });
    cases.push(("duplicate state selection", request, "duplicated"));
    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        id_reuse_policy: 99,
        ..FlowStartOptions::default()
    });
    cases.push(("unknown reuse", request, "unknown ID reuse policy"));
    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        flow_config_override: Some(FlowConfig {
            step_durability: Some(99),
            ..FlowConfig::default()
        }),
        ..FlowStartOptions::default()
    });
    cases.push(("unknown durability", request, "unknown step_durability"));
    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        attributes: vec![
            AttributeWrite {
                key: "a".into(),
                value: Some(scalar_string("one")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "a".into(),
                value: Some(scalar_string("two")),
                ..AttributeWrite::default()
            },
        ],
        ..FlowStartOptions::default()
    });
    cases.push((
        "duplicate Attribute",
        request,
        "attribute keys must be unique",
    ));
    for (name, request, expected) in cases {
        assert_invalid(
            validate_client_request(ClientRequest::StartFlow(&request), &config),
            expected,
        );
        assert!(!name.is_empty());
    }
}

#[test]
fn start_flow_rejects_server_zd_unsupported_options() {
    let config = config();
    let mut cases: Vec<dex::StartFlowRequest> = Vec::new();
    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        flow_start_delay_seconds: 1,
        ..FlowStartOptions::default()
    });
    cases.push(request);
    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        retry_policy: Some(dex::FlowRetryPolicy::default()),
        ..FlowStartOptions::default()
    });
    cases.push(request);
    for request in cases {
        let error = validate_client_request(ClientRequest::StartFlow(&request), &config)
            .expect_err("unsupported option");
        assert_eq!(error.category, ValidationCategory::InvalidArgument);
        assert!(
            error.message.starts_with("server-zd does not support"),
            "{error:?}"
        );
    }
}

#[test]
fn start_flow_rejects_inconsistent_timeout_handler_failure_target() {
    let config = config();
    let cases = [
        (
            FlowTimeoutHandlerOptions {
                failure_proceed_step_type: "recovery".into(),
                ..FlowTimeoutHandlerOptions::default()
            },
            "Flow timeout handler failure target requires the proceed policy",
        ),
        (
            FlowTimeoutHandlerOptions {
                failure_policy: dex::ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
                ..FlowTimeoutHandlerOptions::default()
            },
            "Flow timeout handler proceed policy requires a failure target",
        ),
    ];
    for (handler, expected) in cases {
        let mut request = start_request();
        request.flow_timeout_seconds = 10;
        request.flow_timeout_policy = dex::FlowTimeoutPolicy::Handler as i32;
        request.flow_start_options = Some(FlowStartOptions {
            timeout_handler_options: Some(handler),
            ..FlowStartOptions::default()
        });
        let error = validate_client_request(ClientRequest::StartFlow(&request), &config)
            .expect_err("inconsistent timeout handler failure target");
        assert_eq!(error.category, ValidationCategory::InvalidArgument);
        assert_eq!(error.message, expected);
        assert_eq!(
            error.field_path,
            "flow_start_options.timeout_handler_options.failure_proceed_step_type"
        );
    }
}

#[test]
fn start_flow_rejects_an_unknown_timeout_handler_failure_policy_before_its_target() {
    let config = config();
    let mut request = start_request();
    request.flow_timeout_seconds = 10;
    request.flow_timeout_policy = dex::FlowTimeoutPolicy::Handler as i32;
    request.flow_start_options = Some(FlowStartOptions {
        timeout_handler_options: Some(FlowTimeoutHandlerOptions {
            failure_policy: 99,
            failure_proceed_step_type: "recovery".into(),
            ..FlowTimeoutHandlerOptions::default()
        }),
        ..FlowStartOptions::default()
    });
    let error = validate_client_request(ClientRequest::StartFlow(&request), &config)
        .expect_err("unknown timeout handler failure policy");
    assert_eq!(error.category, ValidationCategory::InvalidArgument);
    assert_eq!(error.message, "unknown Flow timeout handler failure policy");
    assert_eq!(
        error.field_path,
        "flow_start_options.timeout_handler_options.failure_policy"
    );
}

/// Step failure targets that the Go Server accepts without a consistency check.
fn step_options_with_unchecked_failure_targets() -> Vec<StepOptions> {
    vec![
        StepOptions {
            execute_failure_policy: dex::ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
            ..StepOptions::default()
        },
        StepOptions {
            execute_failure_proceed_step_type: "RecoveryStep".into(),
            ..StepOptions::default()
        },
        StepOptions {
            execute_failure_proceed_step_options: Some(Box::new(StepOptions::default())),
            ..StepOptions::default()
        },
    ]
}

#[test]
fn start_flow_accepts_step_failure_target_without_consistency_check() {
    let config = config();
    for step_options in step_options_with_unchecked_failure_targets() {
        let mut request = start_request();
        request.step_options = Some(step_options.clone());
        validate_client_request(ClientRequest::StartFlow(&request), &config)
            .unwrap_or_else(|error| panic!("{step_options:?} is accepted: {error:?}"));
    }
}

#[test]
fn worker_step_decision_accepts_step_failure_target_without_consistency_check() {
    let config = config();
    for step_options in step_options_with_unchecked_failure_targets() {
        let decision = StepDecision {
            next_steps: vec![StepMovement {
                step_type: "NextStep".into(),
                step_options: Some(step_options.clone()),
                ..StepMovement::default()
            }],
            ..StepDecision::default()
        };
        let execute = InvokeExecuteMethodResponse {
            step_decision: Some(decision.clone()),
            ..InvokeExecuteMethodResponse::default()
        };
        validate_worker_response(WorkerResponse::Execute(Some(&execute)), &config)
            .unwrap_or_else(|error| panic!("Execute accepts {step_options:?}: {error:?}"));
        let rpc = InvokeWorkerRpcResponse {
            step_decision: Some(decision),
            ..InvokeWorkerRpcResponse::default()
        };
        validate_worker_response(WorkerResponse::Rpc(Some(&rpc)), &config)
            .unwrap_or_else(|error| panic!("RPC accepts {step_options:?}: {error:?}"));
    }
}

#[test]
fn stop_flow_accepts_an_output_only_for_the_complete_stop_types() {
    let config = config();
    let stop = |stop_type: dex::StopType, output: Option<Value>| dex::StopFlowRequest {
        flow_id: "flow".into(),
        stop_type: stop_type as i32,
        output,
        ..dex::StopFlowRequest::default()
    };
    for stop_type in [
        dex::StopType::GracefulComplete,
        dex::StopType::ForceComplete,
    ] {
        let request = stop(stop_type, Some(scalar_string("done")));
        assert!(validate_client_request(ClientRequest::StopFlow(&request), &config).is_ok());
        let request = stop(stop_type, Some(internal_blob()));
        assert_invalid(
            validate_client_request(ClientRequest::StopFlow(&request), &config),
            "internal_blob_id",
        );
    }
    for stop_type in [
        dex::StopType::Unspecified,
        dex::StopType::Cancel,
        dex::StopType::Terminate,
        dex::StopType::Fail,
    ] {
        let request = stop(stop_type, None);
        assert!(validate_client_request(ClientRequest::StopFlow(&request), &config).is_ok());
        let request = stop(stop_type, Some(scalar_string("done")));
        assert_invalid(
            validate_client_request(ClientRequest::StopFlow(&request), &config),
            "accept an output",
        );
    }
    let mut unknown = stop(dex::StopType::Cancel, None);
    unknown.stop_type = 99;
    assert_invalid(
        validate_client_request(ClientRequest::StopFlow(&unknown), &config),
        "stop type is required",
    );
    let missing_flow_id = dex::StopFlowRequest::default();
    assert_invalid(
        validate_client_request(ClientRequest::StopFlow(&missing_flow_id), &config),
        "flow ID is required",
    );
}

#[test]
fn client_request_variants_preserve_go_messages() {
    let config = config();
    let attributes = dex::SetAttributesRequest {
        flow_id: "flow".into(),
        ..dex::SetAttributesRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::SetAttributes(&attributes), &config),
        "request ID is required",
    );

    let publication = dex::PublishToChannelRequest {
        flow_id: "flow".into(),
        messages: vec![ChannelMessage::default()],
        ..dex::PublishToChannelRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::PublishToChannel(&publication), &config),
        "channel name is required",
    );

    let deletion = dex::DeleteChannelMessageRequest {
        flow_id: "flow".into(),
        channel_name: "channel".into(),
        message_id: "message".into(),
        ..dex::DeleteChannelMessageRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::DeleteChannelMessage(&deletion), &config),
        "request ID is required",
    );

    let invocation = dex::InvokeRpcRequest {
        flow_id: "flow".into(),
        rpc_name: "getStatus".into(),
        request_id: "request".into(),
        timeout_seconds: -1,
        ..dex::InvokeRpcRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::InvokeRpc(&invocation), &config),
        "RPC timeout must be non-negative",
    );
    let empty_lock_key = dex::InvokeRpcRequest {
        flow_id: "flow".into(),
        rpc_name: "getStatus".into(),
        request_id: "request".into(),
        lock_attribute_keys: vec!["counter".into(), String::new()],
        ..dex::InvokeRpcRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::InvokeRpc(&empty_lock_key), &config),
        "lock attribute key is empty",
    );
    let whitespace_lock_key = dex::InvokeRpcRequest {
        lock_attribute_keys: vec![" ".into(), "counter".into(), "counter".into()],
        ..empty_lock_key.clone()
    };
    assert!(
        validate_client_request(ClientRequest::InvokeRpc(&whitespace_lock_key), &config).is_ok(),
        "the Go Server accepts whitespace and duplicate lock keys"
    );

    let update = dex::UpdateFlowConfigRequest {
        flow_id: "flow".into(),
        flow_config: Some(FlowConfig {
            worker_target: Some(WorkerTarget {
                is_pull_mode: false,
                ..WorkerTarget::default()
            }),
            ..FlowConfig::default()
        }),
        ..dex::UpdateFlowConfigRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::UpdateFlowConfig(&update), &config),
        "worker_target is empty",
    );

    let skip = dex::SkipTimerRequest {
        flow_id: "flow".into(),
        step_execution_id: "step:1".into(),
        ..dex::SkipTimerRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::SkipTimer(&skip), &config),
        "timer condition ID or index is required",
    );

    let reset = dex::ResetFlowRequest {
        flow_id: "flow".into(),
        reset_type: 4,
        ..dex::ResetFlowRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::ResetFlow(&reset), &config),
        "step execution ID is required",
    );
    let unknown_policy = dex::ResetFlowRequest {
        flow_id: "flow".into(),
        reset_type: 1,
        sub_flow_reset_policy: 99,
        ..dex::ResetFlowRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::ResetFlow(&unknown_policy), &config),
        "SubFlow reset policy is unknown",
    );
    for policy in 0..=6 {
        let known_policy = dex::ResetFlowRequest {
            sub_flow_reset_policy: policy,
            ..unknown_policy.clone()
        };
        assert!(
            validate_client_request(ClientRequest::ResetFlow(&known_policy), &config).is_ok(),
            "policy {policy} is valid"
        );
    }

    let wait_attribute = dex::WaitForAttributeRequest {
        flow_id: "flow".into(),
        r#match: Some(AttributeMatch {
            key: "status".into(),
            operator: 3,
            operand: Some(scalar_string("ready")),
        }),
        ..dex::WaitForAttributeRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::WaitForAttribute(&wait_attribute), &config),
        "ordering requires an integer or double operand",
    );

    let wait_step = dex::WaitForStepCompletionRequest {
        flow_id: "flow".into(),
        step_type: "Step".into(),
        step_execution_number: "0".into(),
        ..dex::WaitForStepCompletionRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::WaitForStepCompletion(&wait_step), &config),
        "positive integer",
    );
}

#[test]
fn reset_by_event_id_requires_a_positive_event_id() {
    let config = config();
    let by_event_id = |event_id: i64| dex::ResetFlowRequest {
        flow_id: "flow".into(),
        reset_type: dex::FlowResetType::EventId as i32,
        event_id,
        ..dex::ResetFlowRequest::default()
    };
    assert!(validate_client_request(ClientRequest::ResetFlow(&by_event_id(7)), &config).is_ok());
    for event_id in [0, -1] {
        assert_invalid(
            validate_client_request(ClientRequest::ResetFlow(&by_event_id(event_id)), &config),
            "event ID must be positive",
        );
    }
    let with_step_method = dex::ResetFlowRequest {
        step_method: dex::FlowResetStepMethod::Execute as i32,
        ..by_event_id(7)
    };
    assert_invalid(
        validate_client_request(ClientRequest::ResetFlow(&with_step_method), &config),
        "step method is only valid for a Step execution ID",
    );
}

#[test]
fn worker_responses_reject_blob_values_and_bad_decisions() {
    let config = config();
    let bad_write = AttributeWrite {
        key: "key".into(),
        value: Some(internal_blob()),
        ..AttributeWrite::default()
    };
    let wait_for = InvokeWaitForMethodResponse {
        upsert_attributes: vec![bad_write],
        ..InvokeWaitForMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(
            WorkerResponse::WaitFor {
                response: Some(&wait_for),
                parent_flow_config: &config.default_flow_config,
            },
            &config,
        ),
        "internal_blob_id",
        ValidationCategory::RetryableWorkerResponse,
    );

    let execute = InvokeExecuteMethodResponse {
        step_decision: Some(StepDecision::default()),
        ..InvokeExecuteMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(WorkerResponse::Execute(Some(&execute)), &config),
        "empty step decision",
        ValidationCategory::RetryableWorkerResponse,
    );

    let rpc = InvokeWorkerRpcResponse {
        output: Some(internal_blob()),
        ..InvokeWorkerRpcResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(WorkerResponse::Rpc(Some(&rpc)), &config),
        "internal_blob_id",
        ValidationCategory::RetryableWorkerResponse,
    );
}

#[test]
fn nested_worker_step_failure_policies_are_accepted() {
    let config = config();
    let nested = StepOptions {
        wait_for_failure_policy: 2,
        ..StepOptions::default()
    };
    let movement = StepMovement {
        step_type: "NextStep".into(),
        step_options: Some(StepOptions {
            execute_failure_policy: dex::ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
            execute_failure_proceed_step_type: "RecoveryStep".into(),
            execute_failure_proceed_step_options: Some(Box::new(nested)),
            ..StepOptions::default()
        }),
        ..StepMovement::default()
    };
    let decision = StepDecision {
        next_steps: vec![movement],
        ..StepDecision::default()
    };
    let execute = InvokeExecuteMethodResponse {
        step_decision: Some(decision.clone()),
        ..InvokeExecuteMethodResponse::default()
    };
    validate_worker_response(WorkerResponse::Execute(Some(&execute)), &config)
        .expect("nested recovery options are valid");
    let rpc = InvokeWorkerRpcResponse {
        step_decision: Some(decision),
        ..InvokeWorkerRpcResponse::default()
    };
    validate_worker_response(WorkerResponse::Rpc(Some(&rpc)), &config)
        .expect("RPC recovery options are valid");
}

#[test]
fn waiting_conditions_port_go_cases_and_subflow_rejections() {
    let config = config();
    let mut waiting = WaitingCondition {
        waiting_condition_type: 1,
        timer_conditions: vec![TimerCondition {
            duration_seconds: -1,
            ..TimerCondition::default()
        }],
        ..WaitingCondition::default()
    };
    assert_waiting_invalid(
        validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config),
        "negative duration_seconds",
    );
    waiting.timer_conditions.clear();
    waiting.channel_conditions.push(ChannelCondition {
        channel_name: "events".into(),
        at_least: Some(2),
        at_most: Some(1),
        ..ChannelCondition::default()
    });
    assert_waiting_invalid(
        validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config),
        "at_most 1 < at_least 2",
    );
    waiting.channel_conditions.clear();
    waiting.waiting_condition_type = 3;
    waiting.condition_combinations.push(ConditionCombination {
        condition_ids: vec!["missing".into()],
    });
    assert_waiting_invalid(
        validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config),
        "undeclared condition_id",
    );

    let subflow = SubFlowCondition {
        sub_flow_type: "ChildFlow".into(),
        start_step_type: "StartStep".into(),
        options: Some(SubFlowOptions {
            flow_start_delay_seconds: 1,
            ..SubFlowOptions::default()
        }),
        ..SubFlowCondition::default()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![subflow],
        ..WaitingCondition::default()
    };
    let error = validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config)
        .expect_err("delay unsupported");
    assert_eq!(error.category, ValidationCategory::RetryableWorkerResponse);
    assert!(error.message.starts_with("server-zd does not support"));

    let subflow = SubFlowCondition {
        sub_flow_type: "ChildFlow".into(),
        start_step_type: "StartStep".into(),
        options: Some(SubFlowOptions {
            retry_policy: Some(dex::FlowRetryPolicy::default()),
            ..SubFlowOptions::default()
        }),
        ..SubFlowCondition::default()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![subflow],
        ..WaitingCondition::default()
    };
    let error = validate_worker_response(
        WorkerResponse::WaitFor {
            response: Some(&InvokeWaitForMethodResponse {
                waiting_condition: Some(waiting),
                ..InvokeWaitForMethodResponse::default()
            }),
            parent_flow_config: &config.default_flow_config,
        },
        &config,
    )
    .expect_err("retry unsupported");
    assert_eq!(error.category, ValidationCategory::RetryableWorkerResponse);
    assert!(error.message.starts_with("server-zd does not support"));
}

#[test]
fn close_decision_and_timeout_handler_rules() {
    let config = config();
    let execute = InvokeExecuteMethodResponse {
        step_decision: Some(StepDecision {
            close_decision: Some(CloseDecision {
                close_decision_type: 4,
                close_input: Some(Value {
                    kind: Some(value::Kind::IntValue(1)),
                }),
                ..CloseDecision::default()
            }),
            ..StepDecision::default()
        }),
        ..InvokeExecuteMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(WorkerResponse::Execute(Some(&execute)), &config),
        "force fail close input must be a string",
        ValidationCategory::RetryableWorkerResponse,
    );

    let mut request = start_request();
    request.flow_timeout_seconds = 10;
    request.flow_timeout_policy = 3;
    request.flow_start_options = Some(FlowStartOptions {
        timeout_handler_options: Some(FlowTimeoutHandlerOptions {
            failure_policy: 2,
            ..FlowTimeoutHandlerOptions::default()
        }),
        ..FlowStartOptions::default()
    });
    assert_invalid(
        validate_client_request(ClientRequest::StartFlow(&request), &config),
        "Flow timeout handler proceed policy requires a failure target",
    );
}

#[test]
fn attributes_targets_and_stores_reject_invalid_client_inputs() {
    let config = config();
    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        attributes: vec![AttributeWrite {
            key: "empty".into(),
            ..AttributeWrite::default()
        }],
        ..FlowStartOptions::default()
    });
    assert_invalid(
        validate_client_request(ClientRequest::StartFlow(&request), &config),
        "attribute 0 is invalid",
    );

    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        attributes: vec![AttributeWrite {
            key: "secret".into(),
            value: Some(scalar_string("value")),
            is_hard_delete_on_null: true,
            ..AttributeWrite::default()
        }],
        ..FlowStartOptions::default()
    });
    assert_invalid(
        validate_client_request(ClientRequest::StartFlow(&request), &config),
        "hard-delete Attributes require an enabled blob store",
    );

    let mut request = start_request();
    request.flow_start_options = Some(FlowStartOptions {
        flow_config_override: Some(FlowConfig {
            attribute_store_names: Some(dex::AttributeStoreNames {
                names: vec!["missing".into()],
            }),
            ..FlowConfig::default()
        }),
        ..FlowStartOptions::default()
    });
    assert_invalid(
        validate_client_request(ClientRequest::StartFlow(&request), &config),
        "unknown Attribute Store",
    );

    let mut no_target = config.clone();
    no_target.default_flow_config.worker_target = None;
    assert_invalid(
        validate_client_request(ClientRequest::StartFlow(&start_request()), &no_target),
        "worker_target is required",
    );

    let write = dex::SetAttributesRequest {
        flow_id: "flow".into(),
        request_id: "request".into(),
        attributes: vec![AttributeWrite {
            key: "DexWorkQueuePermissions".into(),
            value: Some(scalar_string("value")),
            ..AttributeWrite::default()
        }],
        ..dex::SetAttributesRequest::default()
    };
    assert_invalid(
        validate_client_request(ClientRequest::SetAttributes(&write), &config),
        "managed by the Server",
    );
}

#[test]
fn worker_blob_and_channel_validation_covers_all_written_values() {
    let config = config();
    let cases = vec![
        InvokeWaitForMethodResponse {
            record_events: vec![dex::Kv {
                key: "event".into(),
                value: Some(internal_blob()),
            }],
            ..InvokeWaitForMethodResponse::default()
        },
        InvokeWaitForMethodResponse {
            upsert_step_exe_locals: vec![dex::Kv {
                key: "local".into(),
                value: Some(internal_blob()),
            }],
            ..InvokeWaitForMethodResponse::default()
        },
        InvokeWaitForMethodResponse {
            publish_to_channel: vec![ChannelMessage {
                channel_name: "messages".into(),
                value: Some(internal_blob()),
                ..ChannelMessage::default()
            }],
            ..InvokeWaitForMethodResponse::default()
        },
    ];
    for response in cases {
        assert_worker_invalid(
            validate_worker_response(
                WorkerResponse::WaitFor {
                    response: Some(&response),
                    parent_flow_config: &config.default_flow_config,
                },
                &config,
            ),
            "internal_blob_id",
            ValidationCategory::RetryableWorkerResponse,
        );
    }
    let response = InvokeWaitForMethodResponse {
        publish_to_channel: vec![ChannelMessage::default()],
        ..InvokeWaitForMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(
            WorkerResponse::WaitFor {
                response: Some(&response),
                parent_flow_config: &config.default_flow_config,
            },
            &config,
        ),
        "Channel publication at index 0 is invalid",
        ValidationCategory::RetryableWorkerResponse,
    );
    let response = InvokeWaitForMethodResponse {
        delete_from_channel: vec![dex::ChannelMessageDeletion::default()],
        ..InvokeWaitForMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(
            WorkerResponse::WaitFor {
                response: Some(&response),
                parent_flow_config: &config.default_flow_config,
            },
            &config,
        ),
        "Channel deletion at index 0 is invalid",
        ValidationCategory::RetryableWorkerResponse,
    );
}

#[test]
fn subflow_target_rejection_does_not_reject_nested_failure_policy() {
    let config = config();
    let options = SubFlowOptions {
        flow_config_override: Some(FlowConfig {
            worker_target: Some(WorkerTarget {
                is_pull_mode: false,
                ..WorkerTarget::default()
            }),
            ..FlowConfig::default()
        }),
        ..SubFlowOptions::default()
    };
    let condition = SubFlowCondition {
        sub_flow_type: "ChildFlow".into(),
        start_step_type: "StartStep".into(),
        options: Some(options),
        ..SubFlowCondition::default()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![condition],
        ..WaitingCondition::default()
    };
    let response = InvokeWaitForMethodResponse {
        waiting_condition: Some(waiting),
        ..InvokeWaitForMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(
            WorkerResponse::WaitFor {
                response: Some(&response),
                parent_flow_config: &config.default_flow_config,
            },
            &config,
        ),
        "worker_target is empty",
        ValidationCategory::RetryableWorkerResponse,
    );

    let condition = SubFlowCondition {
        sub_flow_type: "ChildFlow".into(),
        start_step_type: "StartStep".into(),
        step_options: Some(StepOptions {
            execute_failure_policy: 2,
            execute_failure_proceed_step_type: "RecoveryStep".into(),
            ..StepOptions::default()
        }),
        ..SubFlowCondition::default()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![condition],
        ..WaitingCondition::default()
    };
    let response = InvokeWaitForMethodResponse {
        waiting_condition: Some(waiting),
        ..InvokeWaitForMethodResponse::default()
    };
    validate_worker_response(
        WorkerResponse::WaitFor {
            response: Some(&response),
            parent_flow_config: &config.default_flow_config,
        },
        &config,
    )
    .expect("SubFlow Step recovery options are valid");
}

#[test]
fn step_options_port_go_heartbeat_and_state_selection_table() {
    let config = config();
    for heartbeat in [0, 10, 60] {
        let mut request = start_request();
        request.step_options = Some(StepOptions {
            heartbeat_timeout_seconds: heartbeat,
            ..StepOptions::default()
        });
        assert!(validate_client_request(ClientRequest::StartFlow(&request), &config).is_ok());
    }
    for heartbeat in [-1, 1, 9] {
        let mut request = start_request();
        request.step_options = Some(StepOptions {
            heartbeat_timeout_seconds: heartbeat,
            ..StepOptions::default()
        });
        assert_invalid(
            validate_client_request(ClientRequest::StartFlow(&request), &config),
            "heartbeat timeout",
        );
    }
    let mut request = start_request();
    request.step_options = Some(StepOptions {
        wait_for_load_attribute_map_instances: vec!["items/".into(), "items/tenant-a".into()],
        wait_for_load_channel_names: vec!["commands".into()],
        wait_for_load_channel_map_instances: vec!["commands-by-tenant/".into()],
        execute_load_attribute_map_instances: vec!["items/tenant-b".into()],
        execute_load_channel_names: vec!["events".into()],
        execute_load_channel_map_instances: vec!["events-by-tenant/tenant-b".into()],
        ..StepOptions::default()
    });
    assert!(validate_client_request(ClientRequest::StartFlow(&request), &config).is_ok());
}

#[test]
fn flow_config_and_wait_match_port_go_invalid_value_table() {
    let config = config();
    let invalid_configs = [
        (
            FlowConfig {
                step_durability: Some(99),
                ..FlowConfig::default()
            },
            "unknown step_durability",
        ),
        (
            FlowConfig {
                active_step_search_mode: Some(99),
                ..FlowConfig::default()
            },
            "unknown active_step_search_mode",
        ),
        (
            FlowConfig {
                attribute_store_names: Some(dex::AttributeStoreNames {
                    names: vec![String::new()],
                }),
                ..FlowConfig::default()
            },
            "Attribute Store name must not be empty",
        ),
    ];
    for (flow_config, expected) in invalid_configs {
        let request = dex::UpdateFlowConfigRequest {
            flow_id: "flow".into(),
            flow_config: Some(flow_config),
            ..dex::UpdateFlowConfigRequest::default()
        };
        assert_invalid(
            validate_client_request(ClientRequest::UpdateFlowConfig(&request), &config),
            expected,
        );
    }
    let operands = [
        (0, scalar_string("value"), "operator is invalid"),
        (
            1,
            Value {
                kind: Some(value::Kind::DoubleValue(f64::NAN)),
            },
            "double operand must be finite",
        ),
        (
            1,
            Value {
                kind: Some(value::Kind::ObjValue(dex::EncodedObject::default())),
            },
            "supports only string",
        ),
    ];
    for (operator, operand, expected) in operands {
        let request = dex::WaitForAttributeRequest {
            flow_id: "flow".into(),
            r#match: Some(AttributeMatch {
                key: "status".into(),
                operator,
                operand: Some(operand),
            }),
            ..dex::WaitForAttributeRequest::default()
        };
        assert_invalid(
            validate_client_request(ClientRequest::WaitForAttribute(&request), &config),
            expected,
        );
    }
}

#[test]
fn waiting_condition_ids_and_server_owned_timer_state_are_rejected() {
    let config = config();
    let conditions = [
        (
            WaitingCondition {
                waiting_condition_type: 1,
                timer_conditions: vec![TimerCondition {
                    firing_unix_timestamp_seconds: 1,
                    ..TimerCondition::default()
                }],
                ..WaitingCondition::default()
            },
            "server-owned firing_unix_timestamp_seconds",
        ),
        (
            WaitingCondition {
                waiting_condition_type: 1,
                timer_conditions: vec![
                    TimerCondition {
                        condition_id: "same".into(),
                        ..TimerCondition::default()
                    },
                    TimerCondition {
                        condition_id: "same".into(),
                        ..TimerCondition::default()
                    },
                ],
                ..WaitingCondition::default()
            },
            "duplicate condition_id",
        ),
        (
            WaitingCondition {
                waiting_condition_type: 3,
                timer_conditions: vec![TimerCondition::default()],
                condition_combinations: vec![ConditionCombination {
                    condition_ids: vec!["id".into()],
                }],
                ..WaitingCondition::default()
            },
            "empty condition_id",
        ),
        (
            WaitingCondition {
                waiting_condition_type: 3,
                ..WaitingCondition::default()
            },
            "requires at least one condition_combination",
        ),
    ];
    for (waiting, expected) in conditions {
        assert_waiting_invalid(
            validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config),
            expected,
        );
    }
}

#[test]
fn graceful_completion_conditions_follow_the_condition_id_rules_and_allow_one() {
    let config = config();
    let graceful = |condition_id: &str| GracefulCompletionCondition {
        condition_id: condition_id.into(),
    };
    let valid = [
        WaitingCondition {
            waiting_condition_type: 2,
            graceful_completion_conditions: vec![graceful("")],
            ..WaitingCondition::default()
        },
        WaitingCondition {
            waiting_condition_type: 3,
            graceful_completion_conditions: vec![graceful("graceful")],
            condition_combinations: vec![ConditionCombination {
                condition_ids: vec!["graceful".into()],
            }],
            ..WaitingCondition::default()
        },
    ];
    for waiting in valid {
        assert!(
            validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config)
                .is_ok()
        );
    }
    let invalid = [
        (
            WaitingCondition {
                waiting_condition_type: 2,
                graceful_completion_conditions: vec![graceful(""), graceful("")],
                ..WaitingCondition::default()
            },
            "at most one is allowed",
        ),
        (
            WaitingCondition {
                waiting_condition_type: 1,
                timer_conditions: vec![TimerCondition {
                    condition_id: "same".into(),
                    ..TimerCondition::default()
                }],
                graceful_completion_conditions: vec![graceful("same")],
                ..WaitingCondition::default()
            },
            "duplicate condition_id",
        ),
        (
            WaitingCondition {
                waiting_condition_type: 3,
                graceful_completion_conditions: vec![graceful("")],
                condition_combinations: vec![ConditionCombination {
                    condition_ids: vec!["id".into()],
                }],
                ..WaitingCondition::default()
            },
            "graceful completion condition has an empty condition_id",
        ),
    ];
    for (waiting, expected) in invalid {
        assert_waiting_invalid(
            validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config),
            expected,
        );
    }
}

#[test]
fn worker_validation_quotes_non_printable_strings_like_go() {
    let config = config();
    for (condition_id, quoted) in [
        ("del\x7f", "\"del\\x7f\""),
        ("bell\x07", "\"bell\\a\""),
        ("null\x00", "\"null\\x00\""),
        ("zero\u{200b}width", "\"zero\\u200bwidth\""),
        ("control\u{0080}", "\"control\\u0080\""),
        ("private\u{e000}", "\"private\\ue000\""),
    ] {
        let response = InvokeWaitForMethodResponse {
            waiting_condition: Some(WaitingCondition {
                waiting_condition_type: dex::WaitingConditionType::AllCompleted as i32,
                timer_conditions: vec![TimerCondition {
                    condition_id: condition_id.to_owned(),
                    duration_seconds: -1,
                    ..TimerCondition::default()
                }],
                ..WaitingCondition::default()
            }),
            ..InvokeWaitForMethodResponse::default()
        };
        let error = validate_worker_response(
            WorkerResponse::WaitFor {
                response: Some(&response),
                parent_flow_config: &config.default_flow_config,
            },
            &config,
        )
        .expect_err("negative timer duration is invalid");
        assert_eq!(
            error.message,
            format!("timer condition {quoted} has negative duration_seconds -1")
        );
    }
}

#[test]
fn subflow_inherits_parent_effective_flow_config() {
    let mut config = ValidationConfig::default();
    config.attribute_store_names.insert("parent-store".into());
    let parent_flow_config = FlowConfig {
        worker_target: Some(WorkerTarget {
            is_pull_mode: true,
            ..WorkerTarget::default()
        }),
        attribute_store_names: Some(dex::AttributeStoreNames {
            names: vec!["parent-store".into()],
        }),
        ..FlowConfig::default()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: dex::WaitingConditionType::AllCompleted as i32,
        sub_flow_conditions: vec![SubFlowCondition {
            sub_flow_type: "ChildFlow".into(),
            start_step_type: "StartStep".into(),
            ..SubFlowCondition::default()
        }],
        ..WaitingCondition::default()
    };
    assert!(validate_waiting_condition(Some(&waiting), &parent_flow_config, &config).is_ok());
    let response = InvokeWaitForMethodResponse {
        waiting_condition: Some(waiting),
        ..InvokeWaitForMethodResponse::default()
    };
    assert!(
        validate_worker_response(
            WorkerResponse::WaitFor {
                response: Some(&response),
                parent_flow_config: &parent_flow_config,
            },
            &config,
        )
        .is_ok()
    );
}

#[test]
fn default_heartbeat_minimum_matches_go_server() {
    let config = ValidationConfig::default();
    assert_eq!(
        config.minimum_step_heartbeat_timeout,
        Duration::from_secs(10)
    );
    let response = InvokeExecuteMethodResponse {
        step_decision: Some(StepDecision {
            next_steps: vec![StepMovement {
                step_type: "NextStep".into(),
                step_options: Some(StepOptions {
                    heartbeat_timeout_seconds: 1,
                    ..StepOptions::default()
                }),
                ..StepMovement::default()
            }],
            ..StepDecision::default()
        }),
        ..InvokeExecuteMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(WorkerResponse::Execute(Some(&response)), &config),
        "heartbeat timeout must be zero or at least 10s",
        ValidationCategory::RetryableWorkerResponse,
    );

    let mut zero_minimum = config;
    zero_minimum.minimum_step_heartbeat_timeout = Duration::ZERO;
    let mut request = start_request();
    request.step_options = Some(StepOptions {
        heartbeat_timeout_seconds: -1,
        ..StepOptions::default()
    });
    let mut request_config = zero_minimum;
    request_config.default_flow_config.worker_target = Some(WorkerTarget {
        is_pull_mode: true,
        ..WorkerTarget::default()
    });
    assert_invalid(
        validate_client_request(ClientRequest::StartFlow(&request), &request_config),
        "heartbeat timeout must be zero or at least 0s",
    );
}

#[test]
fn timeout_handler_failure_target_requires_proceed_policy() {
    let config = config();
    for failure_policy in [
        dex::ExecuteMethodFailurePolicy::Unspecified as i32,
        dex::ExecuteMethodFailurePolicy::FailFlowOnExecuteMethodFailure as i32,
    ] {
        let handler = FlowTimeoutHandlerOptions {
            failure_policy,
            failure_proceed_step_options: Some(StepOptions::default()),
            ..FlowTimeoutHandlerOptions::default()
        };
        let mut request = start_request();
        request.flow_timeout_seconds = 10;
        request.flow_timeout_policy = dex::FlowTimeoutPolicy::Handler as i32;
        request.flow_start_options = Some(FlowStartOptions {
            timeout_handler_options: Some(handler.clone()),
            ..FlowStartOptions::default()
        });
        assert_invalid(
            validate_client_request(ClientRequest::StartFlow(&request), &config),
            "Flow timeout handler failure target requires the proceed policy",
        );

        let waiting = WaitingCondition {
            waiting_condition_type: dex::WaitingConditionType::AllCompleted as i32,
            sub_flow_conditions: vec![SubFlowCondition {
                sub_flow_type: "ChildFlow".into(),
                start_step_type: "StartStep".into(),
                options: Some(SubFlowOptions {
                    flow_timeout_seconds: 10,
                    flow_timeout_policy: dex::FlowTimeoutPolicy::Handler as i32,
                    timeout_handler_options: Some(handler),
                    ..SubFlowOptions::default()
                }),
                ..SubFlowCondition::default()
            }],
            ..WaitingCondition::default()
        };
        assert_waiting_invalid(
            validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config),
            "Flow timeout handler failure target requires the proceed policy",
        );
    }
}

#[test]
fn recovery_step_type_rejects_reserved_characters() {
    let config = config();
    let response = InvokeExecuteMethodResponse {
        step_decision: Some(StepDecision {
            next_steps: vec![StepMovement {
                step_type: "NextStep".into(),
                step_options: Some(StepOptions {
                    execute_failure_policy: dex::ExecuteMethodFailurePolicy::ProceedToConfiguredStep
                        as i32,
                    execute_failure_proceed_step_type: "a/b".into(),
                    ..StepOptions::default()
                }),
                ..StepMovement::default()
            }],
            ..StepDecision::default()
        }),
        ..InvokeExecuteMethodResponse::default()
    };
    assert_worker_invalid(
        validate_worker_response(WorkerResponse::Execute(Some(&response)), &config),
        "step type contains reserved character",
        ValidationCategory::RetryableWorkerResponse,
    );
}

/// Returns the message and field path of a rejected input.
fn rejection(result: Result<(), ValidationError>) -> (String, String) {
    let error = result.expect_err("must reject invalid input");
    (error.message, error.field_path)
}

fn next_step(step_type: &str, step_options: Option<StepOptions>) -> StepMovement {
    StepMovement {
        step_type: step_type.into(),
        step_options,
        ..StepMovement::default()
    }
}

#[test]
fn worker_step_decision_rejections_use_the_go_server_text() {
    let config = config();
    let short_heartbeat = StepOptions {
        heartbeat_timeout_seconds: 1,
        ..StepOptions::default()
    };
    let cases = [
        (
            StepDecision {
                next_steps: vec![next_step("Next/Step", None)],
                ..StepDecision::default()
            },
            "next step at index 0: step type contains reserved character \"/\"",
            "step_decision.next_steps[0].step_type",
        ),
        (
            StepDecision {
                next_steps: vec![
                    next_step("NextStep", None),
                    next_step("NextStep", Some(short_heartbeat)),
                ],
                ..StepDecision::default()
            },
            "next step at index 1: heartbeat timeout must be zero or at least 10s",
            "step_decision.next_steps[1].step_options.heartbeat_timeout_seconds",
        ),
        (
            StepDecision {
                next_steps: vec![next_step("NextStep", None)],
                cancel_step_types: vec!["Old:Step".into()],
                ..StepDecision::default()
            },
            "cancel step type at index 0: step type contains reserved character \":\"",
            "step_decision.cancel_step_types[0]",
        ),
        (
            StepDecision {
                next_steps: vec![next_step("NextStep", None)],
                cancel_sibling_step_types: vec!["Old$Step".into()],
                ..StepDecision::default()
            },
            "cancel sibling step type at index 0: step type contains reserved character \"$\"",
            "step_decision.cancel_sibling_step_types[0]",
        ),
    ];
    for (decision, message, field_path) in cases {
        let execute = InvokeExecuteMethodResponse {
            step_decision: Some(decision.clone()),
            ..InvokeExecuteMethodResponse::default()
        };
        assert_eq!(
            rejection(validate_worker_response(
                WorkerResponse::Execute(Some(&execute)),
                &config
            )),
            (message.to_owned(), field_path.to_owned())
        );
    }
    let rpc = InvokeWorkerRpcResponse {
        step_decision: Some(StepDecision {
            next_steps: vec![next_step("Next/Step", None)],
            ..StepDecision::default()
        }),
        ..InvokeWorkerRpcResponse::default()
    };
    assert_eq!(
        rejection(validate_worker_response(
            WorkerResponse::Rpc(Some(&rpc)),
            &config
        ))
        .0,
        "next step at index 0: step type contains reserved character \"/\""
    );
}

/// Changes one field of an otherwise valid SubFlow condition.
type SubFlowConditionChange = fn(&mut SubFlowCondition);

#[test]
fn worker_subflow_condition_rejections_use_the_go_server_text() {
    let config = config();
    let subflow_waiting = |configure: SubFlowConditionChange| {
        let mut condition = SubFlowCondition {
            sub_flow_type: "ChildFlow".into(),
            start_step_type: "StartStep".into(),
            ..SubFlowCondition::default()
        };
        configure(&mut condition);
        WaitingCondition {
            waiting_condition_type: dex::WaitingConditionType::AllCompleted as i32,
            sub_flow_conditions: vec![condition],
            ..WaitingCondition::default()
        }
    };
    let cases: [(SubFlowConditionChange, &str, &str); 4] = [
        (
            |condition| condition.start_step_type = "Start/Step".into(),
            "SubFlow condition at index 0: step type contains reserved character \"/\"",
            "waiting_condition.sub_flow_conditions[0].start_step_type",
        ),
        (
            |condition| {
                condition.step_options = Some(StepOptions {
                    execute_load_channel_map_instances: vec![" ".into()],
                    ..StepOptions::default()
                });
            },
            "SubFlow condition at index 0: Execute state load ChannelMap instance is empty",
            "waiting_condition.sub_flow_conditions[0].step_options.execute.ChannelMap[0]",
        ),
        (
            |condition| {
                condition.options = Some(SubFlowOptions {
                    flow_timeout_seconds: -1,
                    ..SubFlowOptions::default()
                });
            },
            "SubFlow condition at index 0: flow timeout must be non-negative",
            "waiting_condition.sub_flow_conditions[0].options.flow_timeout_policy",
        ),
        (
            |condition| {
                condition.options = Some(SubFlowOptions {
                    flow_timeout_seconds: 10,
                    flow_timeout_policy: dex::FlowTimeoutPolicy::Handler as i32,
                    timeout_handler_options: Some(FlowTimeoutHandlerOptions {
                        heartbeat_timeout_seconds: 1,
                        ..FlowTimeoutHandlerOptions::default()
                    }),
                    ..SubFlowOptions::default()
                });
            },
            "SubFlow condition at index 0: Flow timeout handler options: heartbeat timeout must \
             be zero or at least 10s",
            "waiting_condition.sub_flow_conditions[0].options.timeout_handler_options\
             .heartbeat_timeout_seconds",
        ),
    ];
    for (configure, message, field_path) in cases {
        let waiting = subflow_waiting(configure);
        assert_eq!(
            rejection(validate_waiting_condition(
                Some(&waiting),
                &config.default_flow_config,
                &config
            )),
            (message.to_owned(), field_path.to_owned())
        );
    }
}

#[test]
fn start_flow_rejections_use_the_go_server_text() {
    let config = config();
    let mut request = start_request();
    request.start_step_type = "Start/Step".into();
    assert_eq!(
        rejection(validate_client_request(
            ClientRequest::StartFlow(&request),
            &config
        ))
        .0,
        "step type contains reserved character \"/\""
    );

    let mut request = start_request();
    request.flow_timeout_seconds = 10;
    request.flow_timeout_policy = dex::FlowTimeoutPolicy::Handler as i32;
    request.flow_start_options = Some(FlowStartOptions {
        timeout_handler_options: Some(FlowTimeoutHandlerOptions {
            heartbeat_timeout_seconds: 1,
            ..FlowTimeoutHandlerOptions::default()
        }),
        ..FlowStartOptions::default()
    });
    assert_eq!(
        rejection(validate_client_request(
            ClientRequest::StartFlow(&request),
            &config
        ))
        .0,
        "Flow timeout handler options: heartbeat timeout must be zero or at least 10s"
    );

    let durations = [
        (Duration::from_millis(500), "500ms"),
        (Duration::from_millis(1500), "1.5s"),
        (Duration::from_secs(90), "1m30s"),
        (Duration::from_secs(3600), "1h0m0s"),
    ];
    for (minimum, go_text) in durations {
        let mut minimum_config = config.clone();
        minimum_config.minimum_step_heartbeat_timeout = minimum;
        let mut request = start_request();
        request.step_options = Some(StepOptions {
            heartbeat_timeout_seconds: -1,
            ..StepOptions::default()
        });
        assert_eq!(
            rejection(validate_client_request(
                ClientRequest::StartFlow(&request),
                &minimum_config
            ))
            .0,
            format!("heartbeat timeout must be zero or at least {go_text}")
        );
    }
}

#[test]
fn quote_go_string_matches_go_quote_for_combining_marks_and_controls() {
    use dexzd_request_validation::quote_go_string;
    assert_eq!(quote_go_string("e\u{301}"), "\"e\u{301}\"");
    assert_eq!(quote_go_string("नमस्ते"), "\"नमस्ते\"");
    assert_eq!(quote_go_string("\u{301}"), "\"\u{301}\"");
    assert_eq!(quote_go_string("a\u{7f}b"), "\"a\\x7fb\"");
    assert_eq!(quote_go_string("\u{200b}"), "\"\\u200b\"");
    assert_eq!(quote_go_string("tab\t\"q\""), "\"tab\\t\\\"q\\\"\"");
}

#[test]
fn history_window_events_must_be_unlimited_or_within_the_server_maximum() {
    let mut config = config();
    config.max_history_window_events = 500;
    let flow_config = |history_window_events| FlowConfig {
        history_window_events: Some(history_window_events),
        ..FlowConfig::default()
    };
    for (history_window_events, is_valid) in [
        (1, true),
        (500, true),
        (0, true),
        (i32::MAX, true),
        (-1, false),
        (i32::MIN, false),
        (501, false),
        (i32::MAX - 1, false),
    ] {
        for (path, result) in
            validate_history_window_in_every_request(history_window_events, &config)
        {
            if is_valid {
                result.unwrap_or_else(|error| {
                    panic!("{path} accepts window {history_window_events}: {error:?}")
                });
                continue;
            }
            let error = result.expect_err("an out-of-range window is rejected");
            assert!(
                error.field_path.ends_with("history_window_events"),
                "{path}: {error:?}"
            );
            let expected_message = if history_window_events < 0 {
                format!("history_window_events must not be negative, got {history_window_events}")
            } else {
                format!(
                    "a finite history_window_events must be at most 500, got \
                     {history_window_events}; 0 or 2147483647 disables event-count pruning under \
                     any maximum"
                )
            };
            assert_eq!(error.message, expected_message, "{path}");
            if path != "SubFlow" {
                assert_eq!(error.category, ValidationCategory::InvalidArgument);
            }
        }
    }
    let effective = dexzd_request_validation::validate_start_flow_request(
        &dex::StartFlowRequest {
            flow_start_options: Some(FlowStartOptions {
                flow_config_override: Some(flow_config(200)),
                ..FlowStartOptions::default()
            }),
            ..start_request()
        },
        &config,
    )
    .expect("a window within the maximum is valid");
    assert_eq!(effective.history_window_events, Some(200));
    assert_eq!(
        ValidationConfig::default().max_history_window_events,
        1_000_000_000
    );
}

#[test]
fn the_default_maximum_accepts_windows_above_the_old_maximum() {
    let config = config();
    for (history_window_events, is_valid) in [
        (100_001, true),
        (5_000_000, true),
        (1_000_000_000, true),
        (1_000_000_001, false),
        (i32::MAX - 1, false),
    ] {
        for (path, result) in
            validate_history_window_in_every_request(history_window_events, &config)
        {
            if is_valid {
                result.unwrap_or_else(|error| {
                    panic!("{path} accepts window {history_window_events}: {error:?}")
                });
                continue;
            }
            let error = result.expect_err("a window above the default maximum is rejected");
            assert_eq!(
                error.message,
                format!(
                    "a finite history_window_events must be at most 1000000000, got \
                     {history_window_events}; 0 or 2147483647 disables event-count pruning under \
                     any maximum"
                ),
                "{path}"
            );
        }
    }
}

#[test]
fn a_zero_maximum_accepts_every_window_that_is_not_negative() {
    let mut config = config();
    config.max_history_window_events = 0;
    for (history_window_events, is_valid) in [
        (0, true),
        (1, true),
        (1_000_000_001, true),
        (i32::MAX - 1, true),
        (i32::MAX, true),
        (-1, false),
        (i32::MIN, false),
    ] {
        for (path, result) in
            validate_history_window_in_every_request(history_window_events, &config)
        {
            if is_valid {
                result.unwrap_or_else(|error| {
                    panic!("{path} accepts window {history_window_events}: {error:?}")
                });
                continue;
            }
            let error = result.expect_err("a negative window is rejected");
            assert_eq!(
                error.message,
                format!("history_window_events must not be negative, got {history_window_events}"),
                "{path}"
            );
        }
    }
}

#[test]
fn an_unlimited_recorded_window_passes_to_sub_flows_and_clone_forks_under_a_small_maximum() {
    let mut config = config();
    config.max_history_window_events = 500;
    let unlimited_parent = FlowConfig {
        history_window_events: Some(i32::MAX),
        ..config.default_flow_config.clone()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![SubFlowCondition {
            sub_flow_type: "ChildFlow".into(),
            start_step_type: "StartStep".into(),
            ..SubFlowCondition::default()
        }],
        ..WaitingCondition::default()
    };
    validate_waiting_condition(Some(&waiting), &unlimited_parent, &config)
        .expect("a SubFlow inherits the unlimited window of its parent");
    let cloned = validate_clone_fork_flow_config(&unlimited_parent, None, &config)
        .expect("a clone fork keeps the unlimited window of its source");
    assert_eq!(cloned.history_window_events, Some(i32::MAX));
    let shrunk = validate_clone_fork_flow_config(
        &unlimited_parent,
        Some(&FlowConfig {
            history_window_events: Some(200),
            ..FlowConfig::default()
        }),
        &config,
    )
    .expect("a clone fork may set a finite window");
    assert_eq!(shrunk.history_window_events, Some(200));
}

/// Validates the window as a StartFlow, an UpdateFlowConfig, and a SubFlow override.
fn validate_history_window_in_every_request(
    history_window_events: i32,
    config: &ValidationConfig,
) -> [(&'static str, Result<(), ValidationError>); 3] {
    let flow_config = FlowConfig {
        history_window_events: Some(history_window_events),
        ..FlowConfig::default()
    };
    let mut start = start_request();
    start.flow_start_options = Some(FlowStartOptions {
        flow_config_override: Some(flow_config.clone()),
        ..FlowStartOptions::default()
    });
    let update = dex::UpdateFlowConfigRequest {
        flow_id: "flow-1".into(),
        flow_config: Some(flow_config.clone()),
        ..dex::UpdateFlowConfigRequest::default()
    };
    let waiting = WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![SubFlowCondition {
            sub_flow_type: "ChildFlow".into(),
            start_step_type: "StartStep".into(),
            options: Some(SubFlowOptions {
                flow_config_override: Some(flow_config),
                ..SubFlowOptions::default()
            }),
            ..SubFlowCondition::default()
        }],
        ..WaitingCondition::default()
    };
    [
        (
            "StartFlow",
            validate_client_request(ClientRequest::StartFlow(&start), config),
        ),
        (
            "UpdateFlowConfig",
            validate_client_request(ClientRequest::UpdateFlowConfig(&update), config),
        ),
        (
            "SubFlow",
            validate_waiting_condition(Some(&waiting), &config.default_flow_config, config),
        ),
    ]
}

#[test]
fn the_start_override_accepts_and_drops_the_deprecated_delete_switch() {
    let config = config();
    for is_enabled in [true, false] {
        let effective = dexzd_request_validation::validate_start_flow_request(
            &dex::StartFlowRequest {
                flow_start_options: Some(FlowStartOptions {
                    flow_config_override: Some(FlowConfig {
                        delete_expired_history_objects: Some(is_enabled),
                        ..FlowConfig::default()
                    }),
                    ..FlowStartOptions::default()
                }),
                ..start_request()
            },
            &config,
        )
        .expect("any delete switch is accepted");
        assert_eq!(
            effective.delete_expired_history_objects, None,
            "expired history is always deleted, so the run never stores the switch"
        );
    }
}

#[test]
fn the_offload_choice_is_accepted_at_start_and_for_sub_flows_but_never_by_update_flow_config() {
    let config = config();
    for is_offloaded in [true, false] {
        let flow_config = FlowConfig {
            offload_history: Some(is_offloaded),
            ..FlowConfig::default()
        };
        let effective = dexzd_request_validation::validate_start_flow_request(
            &dex::StartFlowRequest {
                flow_start_options: Some(FlowStartOptions {
                    flow_config_override: Some(flow_config.clone()),
                    ..FlowStartOptions::default()
                }),
                ..start_request()
            },
            &config,
        )
        .expect("StartFlow accepts the offload choice");
        assert_eq!(effective.offload_history, Some(is_offloaded));
        let waiting = WaitingCondition {
            waiting_condition_type: 1,
            sub_flow_conditions: vec![SubFlowCondition {
                sub_flow_type: "ChildFlow".into(),
                start_step_type: "StartStep".into(),
                options: Some(SubFlowOptions {
                    flow_config_override: Some(flow_config.clone()),
                    ..SubFlowOptions::default()
                }),
                ..SubFlowCondition::default()
            }],
            ..WaitingCondition::default()
        };
        validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config)
            .expect("a SubFlow override accepts the offload choice");
        let update = dex::UpdateFlowConfigRequest {
            flow_id: "flow-1".into(),
            flow_config: Some(flow_config),
            ..dex::UpdateFlowConfigRequest::default()
        };
        let error = validate_client_request(ClientRequest::UpdateFlowConfig(&update), &config)
            .expect_err("a running Flow keeps its offload choice");
        assert_eq!(error.category, ValidationCategory::InvalidArgument);
        assert_eq!(error.field_path, "flow_config.offload_history");
        assert_eq!(
            error.message,
            "offload_history can be set only when the Flow starts"
        );
    }
    let unset = dexzd_request_validation::validate_start_flow_request(&start_request(), &config)
        .expect("StartFlow without an override is valid");
    assert_eq!(
        unset.offload_history, None,
        "the run start resolves the default"
    );
}

fn sub_flow_wait(override_config: Option<FlowConfig>) -> WaitingCondition {
    WaitingCondition {
        waiting_condition_type: 1,
        sub_flow_conditions: vec![SubFlowCondition {
            sub_flow_type: "ChildFlow".into(),
            start_step_type: "StartStep".into(),
            options: Some(SubFlowOptions {
                flow_config_override: override_config,
                ..SubFlowOptions::default()
            }),
            ..SubFlowCondition::default()
        }],
        ..WaitingCondition::default()
    }
}

/// Issue #1009: only a Worker's own SubFlow parameters make an invalid SubFlow start.
#[test]
fn sub_flow_start_rejection_marks_only_values_the_worker_supplied() {
    let mut config = config();
    config.max_history_window_events = 500;
    let mut parent = config.default_flow_config.clone();
    parent.history_window_events = Some(1000);
    let inherited = validate_waiting_condition(Some(&sub_flow_wait(None)), &parent, &config)
        .expect_err("an inherited window above a lowered limit is rejected");
    assert_eq!(
        inherited.field_path,
        "waiting_condition.sub_flow_conditions[0].options.flow_config_override.history_window_events"
    );
    assert!(!inherited.is_invalid_sub_flow_start, "{inherited:?}");

    let explicit_override = FlowConfig {
        history_window_events: Some(1000),
        ..FlowConfig::default()
    };
    let explicit = validate_waiting_condition(
        Some(&sub_flow_wait(Some(explicit_override))),
        &config.default_flow_config,
        &config,
    )
    .expect_err("an explicit window above the limit is rejected");
    assert_eq!(explicit.field_path, inherited.field_path);
    assert_eq!(explicit.message, inherited.message);
    assert!(explicit.is_invalid_sub_flow_start, "{explicit:?}");
}

#[test]
fn sub_flow_start_rejection_does_not_blame_an_inherited_attribute_store() {
    let mut config = config();
    config.attribute_store_names.insert("kept-store".into());
    let mut parent = config.default_flow_config.clone();
    parent.attribute_store_names = Some(dex::AttributeStoreNames {
        names: vec!["removed-store".into()],
    });
    let inherited = validate_waiting_condition(Some(&sub_flow_wait(None)), &parent, &config)
        .expect_err("an Attribute Store removed since the parent started is rejected");
    assert_eq!(
        inherited.message,
        "unknown Attribute Store \"removed-store\""
    );
    assert!(!inherited.is_invalid_sub_flow_start, "{inherited:?}");

    let unrelated_override = FlowConfig {
        history_window_events: Some(10),
        ..FlowConfig::default()
    };
    let still_inherited = validate_waiting_condition(
        Some(&sub_flow_wait(Some(unrelated_override))),
        &parent,
        &config,
    )
    .expect_err("an override of another field keeps the inherited store");
    assert!(
        !still_inherited.is_invalid_sub_flow_start,
        "{still_inherited:?}"
    );

    let explicit_override = FlowConfig {
        attribute_store_names: Some(dex::AttributeStoreNames {
            names: vec!["removed-store".into()],
        }),
        ..FlowConfig::default()
    };
    let explicit = validate_waiting_condition(
        Some(&sub_flow_wait(Some(explicit_override))),
        &config.default_flow_config,
        &config,
    )
    .expect_err("an override naming an unknown Attribute Store is rejected");
    assert_eq!(explicit.message, inherited.message);
    assert!(explicit.is_invalid_sub_flow_start, "{explicit:?}");
}

#[test]
fn sub_flow_start_rejection_marks_worker_target_and_condition_parameters() {
    let config = config();
    let empty_target = FlowConfig {
        worker_target: Some(WorkerTarget::default()),
        ..FlowConfig::default()
    };
    let error = validate_waiting_condition(
        Some(&sub_flow_wait(Some(empty_target))),
        &config.default_flow_config,
        &config,
    )
    .expect_err("an empty target override is rejected");
    assert_eq!(error.message, "worker_target is empty");
    assert!(error.is_invalid_sub_flow_start, "{error:?}");

    let mut waiting = sub_flow_wait(None);
    waiting.sub_flow_conditions[0].sub_flow_index = 3;
    let error = validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config)
        .expect_err("an unstable index is rejected");
    assert!(error.is_invalid_sub_flow_start, "{error:?}");

    let mut waiting = sub_flow_wait(None);
    waiting.timer_conditions.push(TimerCondition {
        duration_seconds: -1,
        ..TimerCondition::default()
    });
    let error = validate_waiting_condition(Some(&waiting), &config.default_flow_config, &config)
        .expect_err("a negative timer is rejected");
    assert!(!error.is_invalid_sub_flow_start, "{error:?}");
}
