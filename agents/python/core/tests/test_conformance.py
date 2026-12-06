# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The Python core passes the cross-language conformance suite in agents/conformance."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from dex_agents import (
    DEFAULT_MAX_DURABLE_WAIT,
    MAX_SESSION_SETTINGS_BYTES,
    MESSAGE_ROLLOVER_MAX_BYTES_PER_COMMIT,
    MESSAGE_ROLLOVER_MAX_CHUNKS_PER_COMMIT,
    OUTCOME_UNKNOWN_ERROR_MAX_BYTES,
    TOOL_CALL_NOTE_MAX_OUTPUT_BYTES,
    AgentSessionFlow,
    AgentSessionOptions,
    BuiltInTool,
    ListAgentMessagesRequest,
    ToolCallStatus,
    build_plan_execution_message,
    build_turn_failure_note,
)
from dex_agents.builtin_loop import DEFAULT_MAX_MODEL_CALLS_PER_TURN
from dex_agents.builtin_loop.runner import _read_tool_source_envelope, _write_tool_source_envelope
from dex_agents.session_flow import (
    ALL_PENDING_MESSAGES,
    MESSAGE_PAGE_LIMIT,
    SESSION_TERMINAL_LEASE_MAXIMUM_HOST_NAME_LENGTH,
    SESSION_TERMINAL_LEASE_MAXIMUM_TTL_SECONDS,
    SNAPSHOT_MESSAGE_LIMIT,
)
from dex_agents.session_settings import (
    SESSION_SETTINGS_SIZE_TOLERANCE_BYTES,
    check_stored_session_settings,
    session_settings_size,
    validate_session_settings,
)

SUITE_DIR = Path(__file__).resolve().parents[3] / "conformance"


def load_generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location("conformance_generate", SUITE_DIR / "generate.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


generate = load_generator()


def value_documents() -> list[dict[str, Any]]:
    return [
        json.loads(path.read_text(encoding="utf-8"))
        for path in sorted((SUITE_DIR / "values").glob("*.json"))
    ]


def value_cases() -> list[tuple[str, dict[str, str]]]:
    return [
        (document["type"], case) for document in value_documents() for case in document["cases"]
    ]


def test_the_suite_files_match_the_python_core() -> None:
    assert (
        generate.stale_files(generate.build_files()) == []
    ), "run: cd agents/python/core && uv run --frozen python ../../conformance/generate.py"


@pytest.mark.parametrize(
    ("type_name", "case"),
    value_cases(),
    ids=[f"{type_name}/{case['name']}" for type_name, case in value_cases()],
)
def test_every_golden_value_reencodes_to_its_canonical_form(
    type_name: str, case: dict[str, str]
) -> None:
    assert generate.wire_kind(type_name) == next(
        document["wire_kind"] for document in value_documents() if document["type"] == type_name
    )
    assert generate.reencode(type_name, case["wire"]) == case["canonical"]
    assert generate.reencode(type_name, case["canonical"]) == case["canonical"]


def test_every_named_type_and_event_type_has_golden_values() -> None:
    names = json.loads((SUITE_DIR / "names.json").read_text(encoding="utf-8"))
    covered = {document["type"] for document in value_documents()}
    used = {entry["value_type"] for entry in names["persistence"]}
    used |= {entry["input"] for entry in names["step_types"]}
    used |= {entry["input"] for entry in names["rpcs"] if entry["input"] is not None}
    used |= {entry["output"] for entry in names["rpcs"]}
    assert used - covered == set()
    event_cases = {
        case["name"]
        for document in value_documents()
        if document["type"] == "AgentEvent"
        for case in document["cases"]
    }
    assert {f"type-{event_type}" for event_type in names["event_types"]} <= event_cases


def test_the_names_manifest_matches_the_registered_session_flow() -> None:
    names = json.loads((SUITE_DIR / "names.json").read_text(encoding="utf-8"))
    flow = generate.build_manifest_flow()
    assert isinstance(flow, AgentSessionFlow)
    assert [step["name"] for step in names["step_types"]] == [
        definition.step.get_step_type() for definition in flow.get_steps()
    ]
    assert names["enums"]["BuiltInTool"] == [str(tool) for tool in BuiltInTool]
    assert flow.agent_events.name == "AgentEvents"


def test_the_text_table_matches_the_python_core() -> None:
    texts = json.loads((SUITE_DIR / "texts.json").read_text(encoding="utf-8"))
    assert texts == json.loads(generate.render_json(generate.build_texts()))
    [case, *_] = texts["templates"]["plan_execution_message"]
    assert build_plan_execution_message(case["input"]["revision"]) == case["text"]


def test_a_tool_call_note_combines_a_native_surrogate_pair_before_cutting() -> None:
    failure_prefix = "The tool call failed: "

    def note(error: str) -> str:
        # A succeeded output never reaches the note, so a failure's error carries the text.
        record = generate.final_record(ToolCallStatus.FAILED, 0, error=error)
        return build_turn_failure_note([record])

    prefix = "a" * (TOOL_CALL_NOTE_MAX_OUTPUT_BYTES - 3 - len(failure_prefix))
    # Python keeps "\ud83d\ude00" as two code points; the note treats it as one 4-byte emoji.
    assert note(prefix + "\ud83d\ude00x") == note(prefix + "\U0001f600x")
    assert "\ud83d" not in note(prefix + "\ud83d\ude00x")
    assert "[output truncated: 5 of 2002 bytes omitted]" in note(prefix + "\ud83d\ude00x")


def test_the_python_core_reads_every_core_s_tool_source_envelope() -> None:
    names = json.loads((SUITE_DIR / "names.json").read_text(encoding="utf-8"))
    for case in names["stepwise_tool_source_reference"]["cases"]:
        for written in case["written"]:
            assert _read_tool_source_envelope(written) == (case["source_name"], case["reference"])
        own = _write_tool_source_envelope(case["source_name"], case["reference"])
        assert generate.canonicalize_json(json.loads(own)) == case["canonical"]


def test_session_settings_sizes_and_the_limit_match_the_python_core() -> None:
    sizes = json.loads((SUITE_DIR / "names.json").read_text(encoding="utf-8"))[
        "session_settings_sizes"
    ]
    for example in sizes["examples"]:
        expected = example.get("bytes_by_core", {}).get("python", example["bytes"])
        assert session_settings_size(example["settings"]) == expected, example["name"]
    for case in sizes["limit"]:
        settings = {"note": "x" * case["note_length"]}
        assert session_settings_size(settings) == case["bytes"]
        for check, is_accepted in (
            (validate_session_settings, case["is_accepted"]),
            (check_stored_session_settings, case["is_accepted_by_session"]),
        ):
            if is_accepted:
                check(settings)
            else:
                with pytest.raises(ValueError):
                    check(settings)


def test_limits_and_final_statuses_match_the_python_constants() -> None:
    names = json.loads((SUITE_DIR / "names.json").read_text(encoding="utf-8"))
    assert names["limits"] == {
        "snapshot_message_limit": SNAPSHOT_MESSAGE_LIMIT,
        "list_agent_messages_default_limit": ListAgentMessagesRequest().limit,
        "list_agent_messages_maximum_limit": MESSAGE_PAGE_LIMIT,
        "default_max_durable_wait_seconds": int(DEFAULT_MAX_DURABLE_WAIT.total_seconds()),
        "turn_control_at_most": ALL_PENDING_MESSAGES,
        "stepwise_default_max_model_calls_per_turn": DEFAULT_MAX_MODEL_CALLS_PER_TURN,
        "max_session_settings_bytes": MAX_SESSION_SETTINGS_BYTES,
        "session_settings_size_tolerance_bytes": SESSION_SETTINGS_SIZE_TOLERANCE_BYTES,
        "default_message_window_size": AgentSessionOptions().message_window_size,
        "default_message_chunk_size": AgentSessionOptions().message_chunk_size,
        "default_message_chunk_max_bytes": AgentSessionOptions().message_chunk_max_bytes,
        "message_rollover_max_chunks_per_commit": MESSAGE_ROLLOVER_MAX_CHUNKS_PER_COMMIT,
        "message_rollover_max_bytes_per_commit": MESSAGE_ROLLOVER_MAX_BYTES_PER_COMMIT,
        "default_retained_message_limit": AgentSessionOptions().retained_message_limit,
        "tool_call_note_max_output_bytes": TOOL_CALL_NOTE_MAX_OUTPUT_BYTES,
        "outcome_unknown_error_max_bytes": OUTCOME_UNKNOWN_ERROR_MAX_BYTES,
        "session_terminal_lease_maximum_ttl_seconds": SESSION_TERMINAL_LEASE_MAXIMUM_TTL_SECONDS,
        "session_terminal_lease_maximum_host_name_length": (
            SESSION_TERMINAL_LEASE_MAXIMUM_HOST_NAME_LENGTH
        ),
    }
    assert names["final_tool_call_statuses"] == [
        str(status) for status in ToolCallStatus if status.is_final
    ]
