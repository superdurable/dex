# Portions of this file are derived from indeedeng/iwf-java-sdk.
# Those portions are licensed under the Apache License, Version 2.0.
# See LICENSES/Apache-2.0.txt and LEGACY_NOTICES.md.
#
# Modifications Copyright (c) 2026 Super Durable, Inc.
#
# Modifications are licensed under the Sustainable Use License 1.0.
# Third-Party Materials remain under the Apache License, Version 2.0.
# See LICENSE and LEGACY_NOTICES.md.

from __future__ import annotations

import asyncio
import time
from datetime import timedelta
from uuid import uuid4

import pytest

from dex import Client, FlowStatus, StartFlowOptions
from dex.flow_info import SearchFlowEntry

from .async_environment import AsyncDexDevTestEnvironment
from .environment import DexDevTestEnvironment
from .search_flows_flow import KEYWORD_KEY, MAP_KEYWORD_KEY, SearchFlowsFlow
from .shared import unique_id

WAIT_TIMEOUT = timedelta(seconds=30)


def test_search_flows_finds_indexed_flow() -> None:
    flow = SearchFlowsFlow()
    with DexDevTestEnvironment(flow) as environment:
        keyword_value = f"sf-{uuid4().hex}"
        flow_id = unique_id("search-flows")
        environment.client.start_flow(flow, flow_id, keyword_value)
        assert (
            environment.client.wait_for_flow(flow_id, WAIT_TIMEOUT).single_output(str)
            == keyword_value
        )
        query = f"{KEYWORD_KEY} = '{keyword_value}'"
        entry = _poll_for_flow(environment.client, query, flow_id)
        assert entry.flow_id == flow_id
        assert entry.run_id
        assert entry.status == FlowStatus.COMPLETED
        assert entry.started_at is not None
        assert entry.indexed_attributes[KEYWORD_KEY].data == keyword_value


def test_search_flows_rejects_negative_page_size() -> None:
    flow = SearchFlowsFlow()
    with DexDevTestEnvironment(flow) as environment:
        with pytest.raises(ValueError):
            environment.client.search_flows("CustomKeywordField = 'x'", -1)


def test_search_flows_finds_initial_attributes_before_any_step() -> None:
    flow = SearchFlowsFlow()
    flow_id = unique_id("initial-indexes")
    with DexDevTestEnvironment(flow) as environment:
        client = environment.client
        run_id = client.start_flow(
            flow, flow_id, "step-input", _start_options(flow, flow_id)
        )
        try:
            entry = _poll_for_flow(client, _initial_attributes_query(flow_id), flow_id)
            _assert_initial_attributes(entry, flow_id, run_id)
        finally:
            client.stop_flow(flow_id)


def test_async_search_flows_finds_initial_attributes_before_any_step() -> None:
    asyncio.run(_async_search_flows_finds_initial_attributes_before_any_step())


async def _async_search_flows_finds_initial_attributes_before_any_step() -> None:
    flow = SearchFlowsFlow()
    flow_id = unique_id("initial-indexes")
    async with AsyncDexDevTestEnvironment(flow) as environment:
        client = environment.client
        run_id = await client.start_flow(
            flow, flow_id, "step-input", _start_options(flow, flow_id)
        )
        try:
            query = _initial_attributes_query(flow_id)
            deadline = time.monotonic() + WAIT_TIMEOUT.total_seconds()
            while time.monotonic() < deadline:
                page = await client.search_flows(query, 100)
                for entry in page.flows:
                    if entry.flow_id == flow_id:
                        _assert_initial_attributes(entry, flow_id, run_id)
                        return
                await asyncio.sleep(0.2)
            raise AssertionError(f"flow {flow_id} not found via search_flows")
        finally:
            await client.stop_flow(flow_id)


def _start_options(flow: SearchFlowsFlow, flow_id: str) -> StartFlowOptions:
    return (
        StartFlowOptions(task_queue=flow_id)
        .with_attribute(flow.keyword, flow_id)
        .with_attribute(flow.keywords, "instance", f"{flow_id}-map")
    )


def _initial_attributes_query(flow_id: str) -> str:
    return f"{KEYWORD_KEY} = '{flow_id}' AND {MAP_KEYWORD_KEY} = '{flow_id}-map'"


def _assert_initial_attributes(
    entry: SearchFlowEntry, flow_id: str, run_id: str
) -> None:
    assert entry.run_id == run_id
    assert entry.status == FlowStatus.RUNNING
    assert entry.indexed_attributes[KEYWORD_KEY].data == flow_id
    assert entry.indexed_attributes[MAP_KEYWORD_KEY].data == f"{flow_id}-map"


def _poll_for_flow(client: Client, query: str, flow_id: str) -> SearchFlowEntry:
    deadline = time.monotonic() + 30
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            page = client.search_flows(query, 100)
            for entry in page.flows:
                if entry.flow_id == flow_id:
                    return entry
        except Exception as error:  # noqa: BLE001
            last_error = error
        time.sleep(0.2)
    raise AssertionError(f"flow {flow_id} not found via search_flows") from last_error
