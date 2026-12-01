# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Serve a built-in loop agent with every session feature, for the Go remote session tests.

The scripted model reads the current turn's last user text:

* ``say <text>`` answers ``said: <text>``.
* ``publish <message>`` calls ``publish_note``, a write that needs approval.
* ``ask <question> | <choice> ...`` calls ``ask_user`` with those choices and
  no free text.
* ``plan <task> | <task> ...`` drafts those tasks with ``write_todos``; send it
  with ``plan_mode``.
* ``stall <gate>`` waits at that ``FileGate``, then answers.
* ``describe`` answers ``saw <n> images``, counting the image bytes it got.
* The approved plan's message answers ``executed plan``.

After its tool results arrive, the model answers ``<tool>: <output>`` per
result, joined with ``; ``. At startup the Worker stores a PNG in its
``LocalDirectoryMediaStore`` and writes the reference, in snake_case JSON, to
``image-reference.json`` in the state directory.

Usage: remote_session_worker.py <Flow type>, with ``REMOTE_SESSION_STATE_DIR``
naming the state directory. ``REMOTE_SESSION_SUMMARY_INDEXED=1`` turns on
``summary_attributes_indexed``, which registers the summary index keys in the
namespace. ``REMOTE_SESSION_PAYLOAD_KEY_FILE`` names a payload key file; the
Worker then encrypts the session's values with it.
"""

from __future__ import annotations

import asyncio
import base64
import dataclasses
import json
import os
import signal
import sys
import tempfile
from pathlib import Path

from dex import (
    AesGcmPayloadCodec,
    AsyncWorker,
    BlobCacheConfig,
    FilePayloadEncryptionKeyProvider,
    PayloadEncryptionOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)
from dex_agents import AgentSessionFlow, BuiltInTool, LocalDirectoryMediaStore, ToolEffect
from dex_agents.builtin_loop import (
    AgentDefinition,
    BuiltinLoopAgentRunner,
    ModelRequest,
    builtin_agent_session_options,
    function_tool,
)
from dex_agents.testing import (
    BLOB_CACHE_DIR_ENVIRONMENT_VARIABLE,
    SERVER_ADDRESS_ENVIRONMENT_VARIABLE,
    WORKER_READY_LINE,
    FileGate,
    ScriptedModelClient,
    ScriptedModelReply,
    ScriptedToolCall,
    run_agent_worker,
)

STATE_DIR_ENVIRONMENT_VARIABLE = "REMOTE_SESSION_STATE_DIR"
SUMMARY_INDEXED_ENVIRONMENT_VARIABLE = "REMOTE_SESSION_SUMMARY_INDEXED"
PAYLOAD_KEY_FILE_ENVIRONMENT_VARIABLE = "REMOTE_SESSION_PAYLOAD_KEY_FILE"
APPROVED_PLAN_PREFIX = "[Dex] The user approved plan revision"
# A 1x1 PNG.
PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
)


def build_flow(
    flow_type: str, state_dir: Path, media_store: LocalDirectoryMediaStore
) -> AgentSessionFlow:
    @function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE)
    def publish_note(message: str) -> str:
        """Publish a note."""
        return f"published {message}"

    async def respond(request: ModelRequest) -> ScriptedModelReply:
        command = ScriptedModelClient.user_texts(request)[-1]
        results = ScriptedModelClient.tool_results(request)
        verb, _, rest = command.partition(" ")
        if results:
            if verb == "plan":
                return ScriptedModelReply(text=f"drafted {len(_split(rest))} tasks")
            return ScriptedModelReply(
                text="; ".join(f"{result.tool_name}: {result.output}" for result in results)
            )
        if command.startswith(APPROVED_PLAN_PREFIX):
            return ScriptedModelReply(text="executed plan")
        if verb == "say":
            return ScriptedModelReply(text=f"said: {rest}")
        if verb == "publish":
            return ScriptedModelReply(
                tool_calls=[ScriptedToolCall(tool_name="publish_note", arguments={"message": rest})]
            )
        if verb == "ask":
            question, *choices = _split(rest)
            return ScriptedModelReply(
                tool_calls=[
                    ScriptedToolCall(
                        tool_name=BuiltInTool.ASK_USER,
                        arguments={
                            "question": question,
                            "choices": choices,
                            "allows_free_text": False,
                        },
                    )
                ]
            )
        if verb == "plan":
            todos = [{"content": task, "status": "pending"} for task in _split(rest)]
            return ScriptedModelReply(
                tool_calls=[
                    ScriptedToolCall(tool_name=BuiltInTool.WRITE_TODOS, arguments={"todos": todos})
                ]
            )
        if verb == "stall":
            gate = FileGate(state_dir, rest)
            gate.mark_reached()
            await gate.wait_for_release()
            return ScriptedModelReply(text=f"stalled at {rest}")
        if verb == "describe":
            return ScriptedModelReply(text=f"saw {len(request.image_bytes)} images")
        raise ValueError(f"unknown scripted command {command!r}")

    definition = AgentDefinition(
        name="remote-session-test",
        instructions="You are a scripted test agent.",
        model=ScriptedModelClient(respond),
        tools=[publish_note],
        built_in_tools=frozenset({BuiltInTool.ASK_USER, BuiltInTool.WRITE_TODOS}),
        plan_mode_enabled=True,
    )
    options = builtin_agent_session_options(definition)
    if os.environ.get(SUMMARY_INDEXED_ENVIRONMENT_VARIABLE) == "1":
        options = dataclasses.replace(options, summary_attributes_indexed=True)
    return AgentSessionFlow(
        BuiltinLoopAgentRunner(definition, media_store=media_store),
        flow_type=flow_type,
        options=options,
    )


def _split(text: str) -> list[str]:
    return [part.strip() for part in text.split("|") if part.strip()]


def main() -> None:
    flow_type = sys.argv[1]
    state_dir = Path(os.environ[STATE_DIR_ENVIRONMENT_VARIABLE])
    media_store = LocalDirectoryMediaStore(state_dir / "media")
    reference = asyncio.run(media_store.put_image(PNG_BYTES))
    (state_dir / "image-reference.json").write_text(json.dumps(dataclasses.asdict(reference)))
    flow = build_flow(flow_type, state_dir, media_store)
    key_file = os.environ.get(PAYLOAD_KEY_FILE_ENVIRONMENT_VARIABLE)
    if key_file:
        asyncio.run(_serve_encrypted(flow, key_file))
    else:
        run_agent_worker([flow])


async def _serve_encrypted(flow: AgentSessionFlow, key_file: str) -> None:
    """Serve ``flow`` as ``run_agent_worker`` does, encrypting with ``key_file``."""
    cache_dir = os.environ.get(BLOB_CACHE_DIR_ENVIRONMENT_VARIABLE) or tempfile.mkdtemp()
    blob_cache = open_blob_cache(BlobCacheConfig(cache_dir, 64 * 1024 * 1024))
    codec = AesGcmPayloadCodec(FilePayloadEncryptionKeyProvider(key_file))
    worker = AsyncWorker(
        Registry([flow], allow_async_handlers=True),
        blob_cache,
        WorkerOptions(
            server_address=os.environ[SERVER_ADDRESS_ENVIRONMENT_VARIABLE],
            payload_encryption=PayloadEncryptionOptions(codec),
        ),
    )
    stop_requested = asyncio.Event()
    for stop_signal in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(stop_signal, stop_requested.set)
    serving = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30.0)
        print(WORKER_READY_LINE, flush=True)
        await stop_requested.wait()
    finally:
        await worker.stop()
        await serving
        blob_cache.close()


if __name__ == "__main__":
    main()
