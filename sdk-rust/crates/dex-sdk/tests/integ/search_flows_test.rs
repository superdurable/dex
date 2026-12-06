// Portions of this file are derived from indeedeng/iwf-java-sdk.
// Those portions are licensed under the Apache License, Version 2.0.
// See LICENSES/Apache-2.0.txt and LEGACY_NOTICES.md.
//
// Modifications Copyright (c) 2026 Super Durable, Inc.
//
// Modifications are licensed under the Sustainable Use License 1.0.
// Third-Party Materials remain under the Apache License, Version 2.0.
// See LICENSE and LEGACY_NOTICES.md.

use std::time::{Duration, Instant};

use dex_sdk::{
    Client, FlowConfig, FlowStatus, IdReusePolicy, Registry, SdkError, SearchFlowEntry,
    StartFlowOptions, StopFlowOptions,
};
use serde_json::Value as JsonValue;

use crate::search_flows_workflow::{KEYWORD, KEYWORDS, SearchFlowsWorkflow};
use crate::support::{DexDevTestEnvironment, flow_id};

#[test]
#[ignore = "requires dexcli dev"]
fn test_search_flows_finds_indexed_flow() {
    let environment =
        DexDevTestEnvironment::start(Registry::new().register(SearchFlowsWorkflow::new()));
    let workflow = SearchFlowsWorkflow::new();
    let keyword_value = flow_id("sf");
    let flow_id = flow_id("search-flows");
    environment
        .client
        .start_flow_with_options(
            &workflow,
            &flow_id,
            keyword_value.clone(),
            StartFlowOptions::new()
                .id_reuse_policy(IdReusePolicy::Disallow)
                .config_override(FlowConfig::new().history_window_events(2_500)),
        )
        .expect("start indexed Flow");
    assert_eq!(
        keyword_value,
        environment
            .client
            .wait_for_flow_with_timeout(&flow_id, Duration::from_secs(30))
            .and_then(|result| result.single_output::<String>())
            .expect("complete indexed Flow")
    );
    let query = format!("{} = '{}'", SearchFlowsWorkflow::KEYWORD_KEY, keyword_value);
    let entry = poll_for_flow(&environment.client, &query, &flow_id);
    let chain_query = format!("WorkflowId = '{flow_id}'");
    let current = environment
        .client
        .search_flows_page(&chain_query, 100, "")
        .expect("search default current runs");
    assert_eq!(1, current.flows.len());
    assert_eq!(FlowStatus::Completed, current.flows[0].status);
    assert_eq!(flow_id, entry.flow_id);
    assert!(!entry.run_id.is_empty());
    assert_eq!(FlowStatus::Completed, entry.status);
    assert!(entry.started_at.is_some());
    assert_eq!(
        Some(&JsonValue::String(keyword_value)),
        entry
            .indexed_attributes
            .get(SearchFlowsWorkflow::KEYWORD_KEY)
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn test_search_flows_finds_initial_attributes_before_any_step() {
    let environment =
        DexDevTestEnvironment::start(Registry::new().register(SearchFlowsWorkflow::new()));
    let workflow = SearchFlowsWorkflow::new();
    let flow_id = flow_id("initial-indexes");
    let map_value = format!("{flow_id}-map");
    let run_id = environment
        .client
        .start_flow_with_options(
            &workflow,
            &flow_id,
            "step-input".to_owned(),
            StartFlowOptions::new()
                .task_queue(&flow_id)
                .initial_attribute(&KEYWORD, flow_id.clone())
                .initial_attribute_map(&KEYWORDS, "instance", map_value.clone()),
        )
        .expect("start Flow with indexed initial Attributes");
    let query = format!(
        "{} = '{flow_id}' AND {} = '{map_value}'",
        SearchFlowsWorkflow::KEYWORD_KEY,
        SearchFlowsWorkflow::MAP_KEYWORD_KEY,
    );
    let entry = poll_for_flow(&environment.client, &query, &flow_id);
    environment
        .client
        .stop_flow(&flow_id, StopFlowOptions::cancel())
        .expect("cancel Flow after verifying the initial search indexes");
    assert_eq!(entry.run_id, run_id);
    assert_eq!(entry.status, FlowStatus::Running);
    assert_eq!(
        entry
            .indexed_attributes
            .get(SearchFlowsWorkflow::KEYWORD_KEY),
        Some(&JsonValue::String(flow_id)),
    );
    assert_eq!(
        entry
            .indexed_attributes
            .get(SearchFlowsWorkflow::MAP_KEYWORD_KEY),
        Some(&JsonValue::String(map_value)),
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn test_search_flows_rejects_negative_page_size() {
    let environment =
        DexDevTestEnvironment::start(Registry::new().register(SearchFlowsWorkflow::new()));
    assert!(matches!(
        environment
            .client
            .search_flows("CustomKeywordField = 'x'", -1)
            .expect_err("negative search page size must fail"),
        SdkError::InvalidArgument { .. }
    ));
}

fn poll_for_flow(client: &Client, query: &str, flow_id: &str) -> SearchFlowEntry {
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut last_error = None;
    loop {
        match client.search_flows_page(query, 100, "") {
            Ok(page) => {
                if let Some(entry) = page
                    .flows
                    .into_iter()
                    .find(|entry| entry.flow_id == flow_id)
                {
                    return entry;
                }
            }
            Err(error) => last_error = Some(error.to_string()),
        }
        assert!(
            Instant::now() < deadline,
            "Flow {flow_id} not found via SearchFlows: {last_error:?}"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}
