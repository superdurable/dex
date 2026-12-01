# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The CLI core passes every case of agents/conformance/cli_config.json."""

from __future__ import annotations

import json
from importlib import resources
from pathlib import Path
from typing import Any

import pytest
from dex import PayloadEncryptionError, PayloadErrorCategory, ValueMappingError
from dex._payload_message_codec import MISSING_PAYLOAD_CODEC_MESSAGE

from dex_agents_cli_core.cli import (
    _PLAINTEXT_SESSION_TITLE_WARNING as PLAINTEXT_SESSION_TITLE_WARNING,
)
from dex_agents_cli_core.cli import (
    _describe_payload_key_file_source as describe_payload_key_file_source,
)
from dex_agents_cli_core.cli import (
    _is_plaintext_session_title_warned as is_plaintext_session_title_warned,
)
from dex_agents_cli_core.config import (
    ConfigError,
    canonical_operation_name,
    is_session_summary_indexed,
    is_shell_command_allowed,
    parse_config_yaml,
    resolve_config,
    resolve_turn_config,
)
from dex_agents_cli_core.dex_connection import (
    DexConnectionSettings,
    DexConnectionSettingsError,
    describe_payload_encryption_failure,
    describe_payload_key_file_failure_without_path,
    open_payload_encryption,
    resolve_dex_connection_settings,
)
from dex_agents_cli_core.dex_server import DexServerError, _CodecServerAnswer, _require_codec_server
from dex_agents_cli_core.environment import CommandEnvironment, remove_dex_secret_variables
from dex_agents_cli_core.mcp_servers import McpServerSettingsError, resolve_mcp_servers
from dex_agents_cli_core.terminal_ui.launcher import encrypted_plain_chat_line

AGENTS_DIR = Path(__file__).resolve().parents[4]
FIXTURE: dict[str, Any] = json.loads(
    (AGENTS_DIR / "conformance" / "cli_config.json").read_text(encoding="utf-8")
)


def case_id(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("name", ["config.schema.json", "session-settings.schema.json"])
def test_packaged_schema_is_the_shared_schema(name: str) -> None:
    packaged = resources.files("dex_agents_cli_core.schemas").joinpath(name).read_bytes()
    assert packaged == (AGENTS_DIR / "cli" / name).read_bytes()


def untitled_anyof_pointers(schema: Any, pointer: str = "") -> list[str]:
    """Return the JSON Pointer of every ``anyOf`` schema without a ``title``."""
    found: list[str] = []
    if isinstance(schema, dict):
        if "anyOf" in schema and not isinstance(schema.get("title"), str):
            found.append(pointer)
        for key, value in schema.items():
            found.extend(untitled_anyof_pointers(value, f"{pointer}/{key}"))
    elif isinstance(schema, list):
        for index, value in enumerate(schema):
            found.extend(untitled_anyof_pointers(value, f"{pointer}/{index}"))
    return found


@pytest.mark.parametrize("name", ["config.schema.json", "session-settings.schema.json"])
def test_every_anyof_names_its_valid_forms_in_its_title(name: str) -> None:
    schema = json.loads((AGENTS_DIR / "cli" / name).read_text(encoding="utf-8"))
    assert untitled_anyof_pointers(schema) == []


def test_an_anyof_error_carries_the_failed_schemas_title() -> None:
    with pytest.raises(ConfigError) as raised:
        resolve_config({"media": {"store": "/tmp/media"}}, "scripted", None)
    assert raised.value.valid_forms is not None
    assert str(raised.value) == (
        f'schema at "/media/store" (schema keyword anyOf). Use {raised.value.valid_forms}.'
    )
    assert raised.value.valid_forms.startswith('"auto" (a directory on this machine)')


@pytest.mark.parametrize("case", FIXTURE["yaml_cases"], ids=case_id)
def test_yaml_case(case: dict[str, Any]) -> None:
    if "error" in case:
        with pytest.raises(ConfigError) as raised:
            parse_config_yaml(case["text"])
        assert {"code": raised.value.code, "path": raised.value.path} == case["error"]
    else:
        assert parse_config_yaml(case["text"]) == case["value"]


@pytest.mark.parametrize("case", FIXTURE["operation_names"], ids=case_id)
def test_operation_name(case: dict[str, Any]) -> None:
    assert canonical_operation_name(case["name"]) == case["canonical"]


@pytest.mark.parametrize("case", FIXTURE["shell_allow"], ids=lambda case: repr(case["command"]))
def test_shell_allow(case: dict[str, Any]) -> None:
    assert is_shell_command_allowed(case["command"], case["allow"]) is case["is_allowed"]


@pytest.mark.parametrize("case", FIXTURE["config_cases"], ids=case_id)
def test_config_case(case: dict[str, Any]) -> None:
    def resolve() -> dict[str, Any]:
        effective = resolve_config(
            case["config"], case["harness_section"], case["harness_default_model"]
        )
        return effective.to_json()

    if "effective" in case:
        assert resolve() == case["effective"]
    else:
        expect_error(resolve, case["error"])


@pytest.mark.parametrize("case", FIXTURE["session_cases"], ids=case_id)
def test_session_case(case: dict[str, Any]) -> None:
    harness = FIXTURE["session_harness"]
    effective = resolve_config(
        FIXTURE["session_configs"][case["config"]],
        harness["harness_section"],
        harness["harness_default_model"],
    )

    def resolve() -> tuple[dict[str, Any], list[str], str | None]:
        resolution = resolve_turn_config(
            effective,
            case["session_settings"],
            supported_reasoning_efforts=harness["supported_reasoning_efforts"],
        )
        return resolution.config.to_json(), list(resolution.warnings), resolution.reasoning_effort

    if "turn" in case:
        assert resolve() == (case["turn"], case["warnings"], case.get("reasoning_effort"))
    else:
        expect_error(resolve, case["error"])


def expect_error(resolve: Any, expected: dict[str, str]) -> None:
    with pytest.raises(ConfigError) as raised:
        resolve()
    assert raised.value.code == expected["code"]
    if expected["code"] == "schema":
        # Validators order errors differently; the expected one must be among them.
        assert (expected["path"], expected["keyword"]) in raised.value.schema_errors
    else:
        assert raised.value.path == expected["path"]
        assert raised.value.schema_errors == frozenset()


@pytest.mark.parametrize("case", FIXTURE["dex_connection"]["cases"], ids=case_id)
def test_dex_connection_case(case: dict[str, Any]) -> None:
    context = FIXTURE["dex_connection"]["context"]
    effective = resolve_config(
        case["config"], context["harness_section"], context["harness_default_model"]
    )
    variables = CommandEnvironment.from_environment(
        {"HOME": context["home"], **case["environment"]}
    ).dex_connection_variables

    def resolve() -> dict[str, Any]:
        return resolve_dex_connection_settings(
            effective,
            variables,
            config_directory=Path(context["config_path"]).parent,
            home=Path(context["home"]),
            working_directory=Path(context["working_directory"]),
        ).to_json()

    if "settings" in case:
        assert resolve() == case["settings"]
        return
    with pytest.raises(DexConnectionSettingsError) as raised:
        resolve()
    assert {"setting": raised.value.setting, "message": raised.value.message} == case["error"]


def _resolve_payload_settings(
    config: dict[str, Any], environment: dict[str, str]
) -> DexConnectionSettings:
    context = FIXTURE["payload_encryption"]["context"]
    effective = resolve_config(config, context["harness_section"], context["harness_default_model"])
    variables = CommandEnvironment.from_environment(
        {"HOME": context["home"], **environment}
    ).dex_connection_variables
    return resolve_dex_connection_settings(
        effective,
        variables,
        config_directory=Path(context["config_path"]).parent,
        home=Path(context["home"]),
        working_directory=Path(context["working_directory"]),
    )


@pytest.mark.parametrize("case", FIXTURE["payload_encryption"]["cases"], ids=case_id)
def test_payload_encryption_case(case: dict[str, Any]) -> None:
    settings = _resolve_payload_settings(case["config"], case["environment"])
    assert settings.payload_key_file == case["key_file"]
    serialized = settings.to_json()
    if case["key_file"] is None:
        assert "payload_encryption" not in serialized
    else:
        assert serialized["payload_encryption"] == {"key_file": case["key_file"]}
    assert DexConnectionSettings.from_json(serialized) == settings


@pytest.mark.parametrize("case", FIXTURE["payload_encryption"]["summary_cases"], ids=case_id)
def test_payload_encryption_summary_case(case: dict[str, Any]) -> None:
    effective = resolve_config(
        {"dex": {"server": case["server"]}, "sessions": {"summary": case["summary"]}},
        "claude",
        "claude-opus-5-5",
    )
    indexed = is_session_summary_indexed(effective, is_payload_encrypted=case["is_encrypted"])
    assert indexed is case["is_indexed"]
    assert is_plaintext_session_title_warned(effective, case["is_encrypted"]) is case["warns"]


def _payload_message(name: str, **values: str) -> str:
    return str(FIXTURE["payload_encryption"]["messages"][name]).format(**values)


def _settings_with_key_file(path: Path) -> DexConnectionSettings:
    return DexConnectionSettings(payload_key_file=str(path))


def test_payload_key_file_errors_use_the_fixed_sentences(tmp_path: Path) -> None:
    setting = FIXTURE["payload_encryption"]["error_setting"]
    missing = tmp_path / "missing.json"
    with pytest.raises(DexConnectionSettingsError) as raised:
        open_payload_encryption(_settings_with_key_file(missing))
    assert raised.value.setting == setting
    prefix, _, _ = _payload_message(
        "unreadable_key_file", path=str(missing), reason="\0"
    ).partition("\0")
    assert raised.value.message.startswith(prefix)
    assert raised.value.message != prefix

    invalid = tmp_path / "invalid.json"
    invalid.write_text('{"current_key_id": "k1", "keys": {"k1": "c2VjcmV0"}}', encoding="utf-8")
    with pytest.raises(DexConnectionSettingsError) as raised:
        open_payload_encryption(_settings_with_key_file(invalid))
    assert raised.value.setting == setting
    prefix, _, _ = _payload_message("invalid_key_file", path=str(invalid), reason="\0").partition(
        "\0"
    )
    assert raised.value.message.startswith(prefix)
    assert "c2VjcmV0" not in raised.value.message


def test_an_undecryptable_value_uses_the_fixed_sentence(tmp_path: Path) -> None:
    settings = _settings_with_key_file(tmp_path / "keys.json")
    failure = RuntimeError("the session did not open")
    failure.__cause__ = PayloadEncryptionError(
        "decode", PayloadErrorCategory.UNKNOWN_KEY, "no such key", "k9"
    )
    assert describe_payload_encryption_failure(failure, settings) == _payload_message(
        "undecryptable_value",
        path=str(tmp_path / "keys.json"),
        category="unknown_key",
        key_id="k9",
    )
    without_key_id = PayloadEncryptionError("decode", PayloadErrorCategory.MALFORMED, "bad")
    assert describe_payload_encryption_failure(without_key_id, settings) == _payload_message(
        "undecryptable_value", path=str(tmp_path / "keys.json"), category="malformed", key_id="\0"
    ).replace(", key ID \0", "")
    assert describe_payload_encryption_failure(failure, DexConnectionSettings()) is None


def test_worker_host_payload_lines_leave_out_the_key_file_path(tmp_path: Path) -> None:
    settings = _settings_with_key_file(tmp_path / "keys.json")
    failure = RuntimeError("the session did not open")
    failure.__cause__ = PayloadEncryptionError(
        "decode", PayloadErrorCategory.AUTHENTICATION_FAILED, "bad", "k1"
    )
    assert describe_payload_key_file_failure_without_path(failure, settings) == _payload_message(
        "undecryptable_value_without_path", category="authentication_failed", key_id="k1"
    )
    unreadable = RuntimeError("the Worker did not start")
    unreadable.__cause__ = DexConnectionSettingsError(
        "dex.payload_encryption.key_file", f"cannot read the payload key file {tmp_path}"
    )
    described = describe_payload_key_file_failure_without_path(unreadable, settings)
    assert described == _payload_message("unusable_key_file_without_path")
    assert str(tmp_path) not in described
    assert describe_payload_key_file_failure_without_path(RuntimeError("x"), settings) is None


def test_payload_encryption_lines_use_the_fixed_sentences() -> None:
    assert PLAINTEXT_SESSION_TITLE_WARNING == _payload_message("summary_warning")
    assert encrypted_plain_chat_line("1.48.1") == _payload_message(
        "terminal_ui_off", dexcli_version="1.48.1"
    )


def test_an_encrypted_value_without_a_key_file_uses_the_fixed_sentence() -> None:
    failure = RuntimeError("the session did not open")
    failure.__cause__ = ValueMappingError("decode", MISSING_PAYLOAD_CODEC_MESSAGE)
    settings = DexConnectionSettings()
    assert describe_payload_encryption_failure(failure, settings) == _payload_message(
        "missing_key_file"
    )
    other = ValueMappingError("decode", "the JSON is malformed")
    assert describe_payload_encryption_failure(other, settings) is None


@pytest.mark.parametrize(
    "case", FIXTURE["payload_encryption"]["shell_path_cases"], ids=lambda case: case["path"]
)
def test_a_running_dexcli_dev_without_a_codec_server_names_the_quoted_restart(
    case: dict[str, str],
) -> None:
    web_url = "http://127.0.0.1:8802"
    with pytest.raises(DexServerError) as raised:
        _require_codec_server(_CodecServerAnswer(False), web_url, case["path"])
    assert str(raised.value) == _payload_message(
        "dexcli_dev_without_codec", web_url=web_url, shell_path=case["shell_path"]
    )
    with pytest.raises(DexServerError) as raised:
        _require_codec_server(_CodecServerAnswer(False, "HTTP status 500"), web_url, case["path"])
    assert str(raised.value) == _payload_message(
        "dexcli_dev_codec_unverified",
        web_url=web_url,
        reason="HTTP status 500",
        shell_path=case["shell_path"],
    )
    _require_codec_server(_CodecServerAnswer(True), web_url, case["path"])


@pytest.mark.parametrize("case", FIXTURE["payload_encryption"]["variable_only_cases"], ids=case_id)
def test_payload_encryption_from_the_variable_alone_names_its_source(case: dict[str, Any]) -> None:
    context = FIXTURE["payload_encryption"]["context"]
    effective = resolve_config(
        case["config"], context["harness_section"], context["harness_default_model"]
    )
    settings = _resolve_payload_settings(case["config"], case["environment"])
    assert describe_payload_key_file_source(effective, settings) == case["notice"]


@pytest.mark.parametrize(
    "case", FIXTURE["payload_encryption"]["header_variable_cases"], ids=case_id
)
def test_mcp_server_headers_never_read_the_key_file_variable(case: dict[str, Any]) -> None:
    context = FIXTURE["payload_encryption"]["context"]
    effective = resolve_config(
        case["config"], context["harness_section"], context["harness_default_model"]
    )
    # The command expands header references from os.environ after this removal.
    environ = dict(case["environment"])
    remove_dex_secret_variables(environ)
    with pytest.raises(McpServerSettingsError) as raised:
        resolve_mcp_servers(effective, environ)
    assert {"setting": raised.value.setting, "message": raised.value.message} == case["error"]


@pytest.mark.parametrize("case", FIXTURE["mcp_servers"]["cases"], ids=case_id)
def test_mcp_servers_case(case: dict[str, Any]) -> None:
    context = FIXTURE["mcp_servers"]["context"]
    effective = resolve_config(
        case["config"], context["harness_section"], context["harness_default_model"]
    )
    if "servers" in case:
        servers = resolve_mcp_servers(effective, case["environment"])
        assert [
            {
                "name": server.name,
                "url": server.url,
                "headers": dict(server.headers or {}),
                "trust_tool_annotations": server.trusts_tool_annotations,
            }
            for server in servers
        ] == case["servers"]
        for server in servers:
            assert all(value not in repr(server) for value in (server.headers or {}).values())
        return
    with pytest.raises(McpServerSettingsError) as raised:
        resolve_mcp_servers(effective, case["environment"])
    assert {"setting": raised.value.setting, "message": raised.value.message} == case["error"]
    assert str(raised.value) == case["error"]["message"]
